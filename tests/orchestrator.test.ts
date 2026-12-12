import Anthropic from '@anthropic-ai/sdk';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../server/app';
import { loadConfig } from '../server/config';
import { StoryCache } from '../server/orchestrator/cache';
import { orchestratorConfig } from '../server/orchestrator/config';
import { CostLedger, priceUsage } from '../server/orchestrator/costs';
import { AnthropicLlm, GeminiLlm, OpenAiLlm, supportsServerFallback, type LlmClient, type LlmProvider, type LlmRequest, type LlmResult } from '../server/orchestrator/llm';
import { requestKeys } from '../server/keys';
import type { IncomingMessage } from 'node:http';
import { Orchestrator } from '../server/orchestrator/orchestrator';
import { GooglePlaces, OsmPlaces, Routes, type PlacesProvider, type RealPlace } from '../server/orchestrator/places';
import type { StoryEvent, StoryRequestContext } from '../shared/types';

// ---- fakes: no network, no keys ----

const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 };

/** Answers like Claude would, by model, and records every request. */
class FakeLlm implements LlmClient {
  calls: LlmRequest[] = [];
  reviewFails = false;
  plannerReply = '';

  private answer(req: LlmRequest): string {
    if (req.model === 'claude-opus-5-5') return 'The Römer has been the city hall for about six centuries. It was built in 1066 by aliens. On to the next stop.';
    if (req.model === 'claude-sonnet-5-5' && req.system.includes('fact-check')) {
      if (this.reviewFails) throw new Error('overloaded');
      return JSON.stringify({ text: 'The Römer has been the city hall for about six centuries. Walk on to Old St. Nicholas Church.', issues: ['Removed unsupported claim about 1066.'] });
    }
    if (req.model === 'claude-sonnet-5-5') return this.plannerReply;
    return 'You turned left, so the church is now ahead of you. Keep going for about a minute.';
  }

  async complete(req: LlmRequest): Promise<LlmResult> {
    this.calls.push(req);
    return { text: this.answer(req), model: req.model, usage };
  }

  async *stream(req: LlmRequest, onDone: (r: LlmResult) => void): AsyncIterable<string> {
    this.calls.push(req);
    const text = this.answer(req);
    for (const part of text.match(/.{1,20}/g) ?? []) yield part;
    onDone({ text, model: req.model, usage });
  }
}

const realPlaces: RealPlace[] = [
  { id: 'osm:node/1', name: 'Römer', lat: 50.1106, lng: 8.6821, category: 'town hall', facts: ['Built or founded: 1405.'], source: 'osm', distanceMeters: 50 },
  { id: 'osm:node/2', name: 'Old St. Nicholas Church', lat: 50.1104, lng: 8.6832, category: 'church', facts: [], source: 'osm', distanceMeters: 120 },
  { id: 'osm:way/3', name: 'Frankfurt Cathedral', lat: 50.1107, lng: 8.6853, category: 'cathedral', facts: [], source: 'osm', distanceMeters: 300 },
];
const fakePlaces: PlacesProvider = { id: 'osm', nearby: async () => realPlaces.map((p) => ({ ...p })) };

function make(llm: LlmClient | null, dir = mkdtempSync(`${tmpdir()}/orch-`)) {
  const cfg = orchestratorConfig(loadConfig(), {});
  const ledger = new CostLedger(cfg.pricing, cfg.ttsPricePer1kChars, `${dir}/costs.jsonl`);
  return { dir, orch: new Orchestrator({ cfg, clients: llm ? { anthropic: llm } : {}, ledger, cache: new StoryCache(`${dir}/cache`), places: fakePlaces, routes: new Routes('estimate') }) };
}

const context: StoryRequestContext = {
  intent: 'arrival',
  city: 'Frankfurt am Main',
  place: { id: 'roemerberg', name: 'Römer and Römerberg', facts: ['The Römer has been the city hall for about six centuries.'] },
  distanceMeters: 20,
  direction: 'right',
  facingCompass: 'north',
  walkingCompass: 'north',
  speedKmh: 4.5,
  nearby: [],
  heardNames: [],
  nextStopName: 'Old St. Nicholas Church',
  localTime: '15:30',
  style: { tone: 'warm', lengthWords: 100 },
};

async function collect(it: AsyncIterable<string>): Promise<string> {
  let s = '';
  for await (const c of it) s += c;
  return s.trim();
}

// ---- tests ----

describe('orchestrator config', () => {
  it('uses the model plan from ai.config.json, with env overrides', () => {
    const cfg = orchestratorConfig(loadConfig(), {});
    expect(cfg.roles.story.model).toBe('claude-opus-5-5');
    expect(cfg.roles.live.model).toBe('claude-haiku-5-5');
    expect(cfg.roles.review.model).toBe('claude-sonnet-5-5');
    expect(cfg.roles.planner.model).toBe('claude-sonnet-5-5');
    expect(cfg.narration).toEqual({ provider: 'elevenlabs', fallback: 'browser' });
    const over = orchestratorConfig(loadConfig(), { ORCH_LIVE_MODEL: 'claude-sonnet-5-5', STORY_LANGUAGE: 'de', PLACES_PROVIDER: 'google' });
    expect(over.roles.live.model).toBe('claude-sonnet-5-5');
    expect(over.language).toBe('de');
    expect(over.places.provider).toBe('google');
  });
});

describe('model routing', () => {
  it('sends in-walk requests to the fast model and arrivals to the story model', async () => {
    const llm = new FakeLlm();
    const { orch } = make(llm);

    const turn = await orch.story({ ...context, intent: 'motion', motion: { kind: 'turned', description: 'turned left' } });
    expect(turn.role).toBe('live');
    expect(await collect(turn.chunks)).toMatch(/turned left/);
    expect(llm.calls.at(-1)?.model).toBe('claude-haiku-5-5');

    const more = await orch.story({ ...context, intent: 'deep-dive' });
    await collect(more.chunks);
    expect(llm.calls.at(-1)?.model).toBe('claude-haiku-5-5');

    const arrive = await orch.story(context);
    expect(arrive).toMatchObject({ role: 'story', model: 'claude-opus-5-5', cached: false });
    await collect(arrive.chunks);
    // Walker is already there: low effort for speed.
    expect(llm.calls.at(-1)).toMatchObject({ model: 'claude-opus-5-5', effort: 'low' });
  });

  it('writes with Opus, fact-checks with Sonnet, caches, and then serves the cache with no model call', async () => {
    const llm = new FakeLlm();
    const { orch } = make(llm);
    const prefetch = await orch.story({ ...context, directionNeutral: true });
    const text = await collect(prefetch.chunks);
    expect(text).not.toMatch(/aliens/); // the review pass removed the made-up claim
    expect(llm.calls.map((c) => c.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(llm.calls[1].jsonSchema).toBeDefined();

    const arrive = await orch.story(context); // same stop, walker now there, facing a direction
    expect(arrive).toMatchObject({ cached: true, model: 'claude-opus-5-5' });
    const spoken = await collect(arrive.chunks);
    expect(spoken.startsWith('Look to your right.')).toBe(true);
    expect(spoken).toMatch(/six centuries/);
    expect(llm.calls).toHaveLength(2);
    expect(orch.ledger.summary().cacheHits).toBe(1);
  });

  it('keeps the cache across restarts and misses it when the facts change', async () => {
    const llm = new FakeLlm();
    const { orch, dir } = make(llm);
    await orch.pregenerate(context);
    const again = make(new FakeLlm(), dir).orch;
    expect((await again.pregenerate(context)).fromCache).toBe(true);
    const edited = { ...context, place: { ...context.place, facts: [...context.place.facts, 'A new fact.'] } };
    expect((await again.pregenerate(edited)).fromCache).toBe(false);
  });

  it('does not cache a story whose fact-check failed, but still returns it', async () => {
    const llm = new FakeLlm();
    llm.reviewFails = true;
    const { orch } = make(llm);
    const r = await orch.pregenerate(context);
    expect(r).toMatchObject({ cached: false, story: { reviewer: null } });
    expect(orch.cache.size).toBe(0);
  });

  it('translates through the review model and tells the live model which language to speak', async () => {
    const llm = new FakeLlm();
    const { orch } = make(llm);
    await orch.pregenerate(context, { language: 'de' });
    expect(llm.calls[1].user).toMatch(/Target language: de/);
    await collect((await orch.story({ ...context, intent: 'teaser' }, { language: 'de' })).chunks);
    expect(llm.calls.at(-1)?.system).toMatch(/language with code "de"/);
  });

  it('answers questions with the fast model, grounded in the brief', async () => {
    const llm = new FakeLlm();
    const { orch } = make(llm);
    const run = orch.ask(context, 'How old is it?');
    await collect(run.chunks);
    const req = llm.calls.at(-1)!;
    expect(req.model).toBe('claude-haiku-5-5');
    expect(req.user).toMatch(/The walker asks: "How old is it\?"/);
    expect(req.user).toMatch(/six centuries/);
    expect(req.system).toMatch(/don't know/);
  });

  it('falls back to the offline template without an Anthropic key', async () => {
    const { orch } = make(null);
    expect(orch.ready).toBe(false);
    const run = await orch.story(context);
    expect(run).toMatchObject({ model: 'template', role: 'offline' });
    expect(await collect(run.chunks)).toMatch(/Look to your right/);
    await expect(orch.pregenerate(context)).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });
});

describe('cost log', () => {
  it('prices every call per model and role and appends it to the log file', async () => {
    const llm = new FakeLlm();
    const { orch, dir } = make(llm);
    await orch.pregenerate(context);
    await collect((await orch.story({ ...context, intent: 'wrap-up' })).chunks);
    orch.ledger.recordTts('elevenlabs', 'eleven_v4_turbo', 1200);

    const s = orch.ledger.summary();
    // Opus: 1000 in × $4/M + 200 out × $20/M = $0.008
    expect(s.byModel['claude-opus-5-5'].usd).toBeCloseTo(0.008, 6);
    expect(s.byModel['claude-sonnet-5-5'].usd).toBeCloseTo(0.004, 6);
    expect(s.byModel['claude-haiku-5-5'].usd).toBeCloseTo(0.0002, 6);
    expect(s.byRole.story.calls).toBe(1);
    expect(s.byRole.review.calls).toBe(1);
    expect(s.byRole.live.calls).toBe(1);
    expect(s.byRole.narration).toMatchObject({ characters: 1200, unpriced: 1 });
    expect(s.totalUsd).toBeCloseTo(0.0122, 6);

    const lines = readFileSync(`${dir}/costs.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatchObject({ kind: 'llm', role: 'story', model: 'claude-opus-5-5' });
  });

  it('counts cache reads and writes', () => {
    const p = priceUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 }, { input: 2, output: 10 });
    expect(p).toBeCloseTo(0.2 + 2.5, 6);
    expect(priceUsage(usage, undefined)).toBeNull();
  });
});

describe('tour director', () => {
  it('plans only with real places and drops anything the model made up', async () => {
    const llm = new FakeLlm();
    llm.plannerReply = JSON.stringify({
      title: 'Old town in an hour',
      intro: 'From the town hall to the cathedral.',
      stops: [
        { id: 'osm:node/1', reason: 'The town hall square.' },
        { id: 'osm:node/999', reason: 'A place that does not exist.' },
        { id: 'osm:way/3', reason: 'The cathedral.' },
      ],
    });
    const { orch } = make(llm);
    const plan = await orch.planTour({ lat: 50.1109, lng: 8.6821, minutes: 60, city: 'Frankfurt am Main' });
    expect(plan.planner).toBe('claude-sonnet-5-5');
    expect(plan.stops.map((s) => s.name)).toEqual(['Römer', 'Frankfurt Cathedral']);
    expect(plan.legs).toHaveLength(1);
    expect(plan.legs[0].source).toBe('estimate');
    expect(plan.locations.locations[0]).toMatchObject({ order: 1, name: 'Römer', id: 'osm-node-1' });
    expect(llm.calls.at(-1)?.user).toMatch(/osm:node\/2 \| Old St\. Nicholas Church/);
  });

  it('plans nearest-first without a model', async () => {
    const { orch } = make(null);
    const plan = await orch.planTour({ lat: 50.1109, lng: 8.6821, minutes: 60 });
    expect(plan.planner).toBe('nearest-first');
    expect(plan.stops.map((s) => s.name)).toEqual(['Römer', 'Old St. Nicholas Church', 'Frankfurt Cathedral']);
  });
});

describe('places and routes (mocked APIs)', () => {
  it('reads OpenStreetMap places from Overpass', async () => {
    let body = '';
    const fetchMock = (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return Response.json({
        elements: [
          { type: 'node', id: 1, lat: 50.1106, lon: 8.6821, tags: { name: 'Römer', historic: 'building', start_date: '1405' } },
          { type: 'way', id: 3, center: { lat: 50.1107, lon: 8.6853 }, tags: { name: 'Kaiserdom', 'name:en': 'Frankfurt Cathedral', amenity: 'place_of_worship', building: 'cathedral' } },
          { type: 'node', id: 4, lat: 50.11, lon: 8.68, tags: { name: 'Römer', tourism: 'attraction' } },
          { type: 'node', id: 5, lat: 50.11, lon: 8.68, tags: { tourism: 'artwork' } },
        ],
      });
    }) as unknown as typeof fetch;
    const list = await new OsmPlaces(fetchMock, 'https://overpass.test').nearby({ lat: 50.1109, lng: 8.6821, radiusMeters: 500 });
    expect(decodeURIComponent(body)).toMatch(/around:500,50.1109,8.6821/);
    expect(list.map((p) => p.name)).toEqual(['Römer', 'Frankfurt Cathedral']);
    expect(list[0]).toMatchObject({ id: 'osm:node/1', category: 'building', facts: ['Built or founded: 1405.'] });
    expect(list[1].category).toBe('cathedral');
  });

  it('reads Google Places and asks Google Routes for walking legs', async () => {
    const seen: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const fetchMock = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      if (url.includes('places.googleapis.com')) {
        return Response.json({ places: [{ id: 'abc', displayName: { text: 'Römer' }, location: { latitude: 50.1106, longitude: 8.6821 }, primaryType: 'historical_landmark', editorialSummary: { text: 'Frankfurt city hall.' } }] });
      }
      return Response.json({ routes: [{ distanceMeters: 240, duration: '190s' }] });
    }) as unknown as typeof fetch;
    const places = await new GooglePlaces(fetchMock, 'test-key').nearby({ lat: 50.11, lng: 8.68, radiusMeters: 300 });
    expect(places[0]).toMatchObject({ id: 'google:abc', name: 'Römer', category: 'historical landmark', facts: ['Frankfurt city hall.'] });
    expect(seen[0].headers['X-Goog-Api-Key']).toBe('test-key');
    const legs = await new Routes('google', fetchMock, 'test-key').legs([places[0], realPlaces[2]]);
    expect(legs[0]).toEqual({ fromId: 'google:abc', toId: 'osm:way/3', distanceMeters: 240, durationSeconds: 190, source: 'google' });
    expect((seen[1].body as { travelMode: string }).travelMode).toBe('WALK');
    const down = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    }) as unknown as typeof fetch;
    await expect(new OsmPlaces(down).nearby({ lat: 0, lng: 0, radiusMeters: 1 })).rejects.toThrow('OpenStreetMap (Overpass) could not be reached: ENOTFOUND');
    await expect(new GooglePlaces(fetchMock, '').nearby({ lat: 0, lng: 0, radiusMeters: 1 })).rejects.toThrow(/GOOGLE_MAPS_API_KEY/);
  });
});

describe('Claude adapter (real SDK, mocked HTTP)', () => {
  /** A Messages API streaming response, as Server-Sent Events. */
  function sse(model: string, text: string): Response {
    const events = [
      ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
      ['content_block_stop', { type: 'content_block_stop', index: 0 }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } }],
      ['message_stop', { type: 'message_stop' }],
    ];
    const body = events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify(d)}\n\n`).join('');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  }

  it('sends effort, structured output and refusal fallbacks only where the model supports them', async () => {
    const requests: { headers: Headers; body: Record<string, unknown> }[] = [];
    const fetchMock = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      requests.push({ headers: new Headers(init.headers), body });
      return sse(body.model, body.model.includes('sonnet') ? '{"text":"ok","issues":[]}' : 'Hello there.');
    }) as unknown as typeof fetch;
    const llm = new AnthropicLlm(new Anthropic({ apiKey: 'test', fetch: fetchMock, maxRetries: 0 }));

    const review = await llm.complete({ model: 'claude-sonnet-5-5', system: 's', user: 'u', maxTokens: 100, effort: 'medium', jsonSchema: { type: 'object' } });
    expect(review).toEqual({ text: '{"text":"ok","issues":[]}', model: 'claude-sonnet-5-5', usage: { inputTokens: 50, outputTokens: 7, cacheReadTokens: 10, cacheWriteTokens: 0 } });
    expect(requests[0].body).toMatchObject({ model: 'claude-sonnet-5-5', fallbacks: 'default', output_config: { effort: 'medium', format: { type: 'json_schema' } } });
    expect(requests[0].headers.get('anthropic-beta')).toMatch(/server-side-fallback-2026-07-01/);

    let done: { model: string } | null = null;
    let streamed = '';
    for await (const c of llm.stream({ model: 'claude-haiku-5-5', system: 's', user: 'u', maxTokens: 100, effort: 'low' }, (r) => (done = r))) streamed += c;
    expect(streamed).toBe('Hello there.');
    expect(done).toMatchObject({ model: 'claude-haiku-5-5' });
    // Haiku has no server-side fallback: don't send it.
    expect(requests[1].body.fallbacks).toBeUndefined();
    expect(requests[1].headers.get('anthropic-beta')).toBeNull();
    expect(requests[1].body).toMatchObject({ output_config: { effort: 'low' } });
  });

  it('knows which models take server-side fallbacks', () => {
    expect(supportsServerFallback('claude-opus-5-5')).toBe(true);
    expect(supportsServerFallback('claude-sonnet-5-5')).toBe(true);
    expect(supportsServerFallback('claude-haiku-5-5')).toBe(false);
  });
});

describe('API server error handling', () => {
  it('answers 500 and keeps running when a places service is down', async () => {
    const cfg = orchestratorConfig(loadConfig(), {});
    const broken: PlacesProvider = {
      id: 'osm',
      nearby: async () => {
        throw new Error('OpenStreetMap (Overpass) could not be reached: ENOTFOUND');
      },
    };
    const orch = new Orchestrator({ cfg, clients: {}, ledger: new CostLedger({}, {}, null), cache: new StoryCache(null), places: broken, routes: new Routes('estimate') });
    const server = createServer(createHandler(loadConfig(), { orchestrator: orch }));
    await new Promise<void>((r) => server.listen(0, r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${url}/api/plan`, { method: 'POST', body: JSON.stringify({ lat: 50.11, lng: 8.68 }) });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/could not be reached/);
    expect((await fetch(`${url}/api/orchestrator`)).status).toBe(200);
    server.close();
  });
});

describe('orchestrator through the API server', () => {
  let server: Server;
  let base = '';
  const llm = new FakeLlm();
  const { orch } = make(llm);

  beforeAll(async () => {
    server = createServer(createHandler(loadConfig(), { orchestrator: orch }));
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const events = async (res: Response) =>
    (await res.text())
      .split('\n\n')
      .filter((f) => f.startsWith('data: '))
      .map((f) => JSON.parse(f.slice(6)) as StoryEvent);

  it('is offered as a text provider that is always available', async () => {
    const list = (await (await fetch(base + '/api/providers')).json()) as { id: string; kind: string; configured: boolean }[];
    expect(list.find((p) => p.id === 'orchestrator' && p.kind === 'text')?.configured).toBe(true);
    const info = await (await fetch(base + '/api/orchestrator')).json();
    expect(info).toMatchObject({ ready: true, roles: { story: { model: 'claude-opus-5-5' }, live: { model: 'claude-haiku-5-5' } } });
  });

  it('streams /api/story through the orchestrator, then from cache', async () => {
    const first = await events(await post('/api/story', { context: { ...context, directionNeutral: true }, text: { provider: 'orchestrator', model: 'auto' } }));
    expect(first[0]).toMatchObject({ type: 'meta', provider: 'orchestrator', model: 'claude-opus-5-5' });
    expect(first.filter((e) => e.type === 'sentence').length).toBeGreaterThan(0);
    expect(first.at(-1)).toMatchObject({ type: 'done' });

    const second = await events(await post('/api/story', { context, text: { provider: 'orchestrator', model: 'auto' } }));
    expect(second[0]).toMatchObject({ type: 'meta', model: 'claude-opus-5-5 (cached)' });
    expect(second[1]).toMatchObject({ type: 'sentence', text: 'Look to your right. That is Römer and Römerberg.' });
  });

  it('answers questions, plans tours and reports costs', async () => {
    const answer = await events(await post('/api/ask', { context, question: 'Who built it?' }));
    expect(answer[0]).toMatchObject({ model: 'claude-haiku-5-5' });
    expect((await post('/api/ask', { context })).status).toBe(400);

    llm.plannerReply = JSON.stringify({ title: 'T', intro: 'I', stops: [{ id: 'osm:node/2', reason: 'r' }] });
    const plan = await (await post('/api/plan', { lat: 50.11, lng: 8.68 })).json();
    expect(plan.stops.map((s: { name: string }) => s.name)).toEqual(['Old St. Nicholas Church']);
    expect((await post('/api/plan', {})).status).toBe(400);

    const nearby = await (await fetch(`${base}/api/places?lat=50.11&lng=8.68&radius=300`)).json();
    expect(nearby).toHaveLength(3);
    expect((await fetch(`${base}/api/places?lat=x`)).status).toBe(400);

    const costs = await (await fetch(base + '/api/costs')).json();
    expect(costs.byRole.planner.calls).toBe(1);
    expect(Object.keys(costs.byModel).sort()).toEqual(['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);
    expect(costs.cacheHits).toBe(1);
    expect(costs.totalUsd).toBeGreaterThan(0);
  });
});

describe('per-part models and API keys from the app', () => {
  function withFactory() {
    const made: { provider: LlmProvider; key: string; llm: FakeLlm }[] = [];
    const cfg = orchestratorConfig(loadConfig(), {});
    const orch = new Orchestrator({
      cfg,
      clients: {},
      ledger: new CostLedger(cfg.pricing, {}, null),
      cache: new StoryCache(null),
      places: fakePlaces,
      routes: new Routes('estimate'),
      llmFactory: (provider, key) => {
        const llm = new FakeLlm();
        made.push({ provider, key, llm });
        return llm;
      },
    });
    return { orch, made };
  }

  it('offers models from every text provider, Claude defaults first', () => {
    const cfg = orchestratorConfig(loadConfig(), {});
    const ids = cfg.modelOptions.map((o) => `${o.provider}:${o.model}`);
    expect(ids.slice(0, 3)).toEqual(['anthropic:claude-opus-5-5', 'anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5']);
    expect(ids).toContain('openai:gpt-6.2-sol');
    expect(ids).toContain('gemini:gemini-3.8-flash');
  });

  it('uses a key typed into the app, and lets each part run on another provider', async () => {
    const { orch, made } = withFactory();
    expect(orch.ready).toBe(false);
    expect(orch.readyFor({ anthropic: 'sk-ant-test' })).toBe(true);

    const run = await orch.story({ ...context, intent: 'motion' }, { keys: { openai: 'sk-test' }, models: { live: 'gpt-6.2-sol' } });
    await collect(run.chunks);
    expect(run.model).toBe('gpt-6.2-sol');
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ provider: 'openai', key: 'sk-test' });
    expect(made[0].llm.calls[0].model).toBe('gpt-6.2-sol');
    expect(orch.ledger.summary().byModel['gpt-6.2-sol'].calls).toBe(1);
  });

  it('ignores models that are not on the list and says which key is missing', async () => {
    const { orch } = withFactory();
    expect(orch.rolesFor({ story: 'made-up-model', live: 'gemini-3.8-flash' })).toMatchObject({ story: { model: 'claude-opus-5-5' }, live: { model: 'gemini-3.8-flash' } });
    // Only a Gemini key, but stop stories still use Claude Opus.
    await expect(orch.story(context, { keys: { gemini: 'g' }, models: { live: 'gemini-3.8-flash' } })).rejects.toThrow(
      'No API key set for anthropic (stop stories uses claude-opus-5-5). Add it in Settings.',
    );
  });

  it('reads keys from request headers, and can be switched off', () => {
    const req = { headers: { 'x-anthropic-key': ' sk-ant-1 ', 'x-openai-key': 'bad key with spaces', 'x-google-maps-key': 'AIza1' } } as unknown as IncomingMessage;
    expect(requestKeys(req, {})).toEqual({ anthropic: 'sk-ant-1', google: 'AIza1' });
    expect(requestKeys(req, { ALLOW_CLIENT_KEYS: 'false' })).toEqual({});
  });

  it('sends the right request shape to OpenAI and Gemini', async () => {
    let openaiParams: Record<string, unknown> = {};
    const openai = new OpenAiLlm({
      responses: {
        create: async (p: Record<string, unknown>) => {
          openaiParams = p;
          return { output_text: '{"ok":true}', model: 'gpt-6.2-sol', usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens: 40 } } };
        },
      },
    } as never);
    const r1 = await openai.complete({ model: 'gpt-6.2-sol', system: 's', user: 'u', maxTokens: 500, effort: 'medium', jsonSchema: { type: 'object' } });
    expect(r1).toEqual({ text: '{"ok":true}', model: 'gpt-6.2-sol', usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 } });
    expect(openaiParams).toMatchObject({ model: 'gpt-6.2-sol', instructions: 's', input: 'u', max_output_tokens: 500, stream: false, text: { format: { type: 'json_schema', strict: true } } });

    let geminiParams: { model?: string; config?: Record<string, unknown> } = {};
    const gemini = new GeminiLlm({
      models: {
        generateContent: async (p: typeof geminiParams) => {
          geminiParams = p;
          return { text: 'Hallo.', modelVersion: 'gemini-3.8-flash', usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 5 } };
        },
      },
    } as never);
    const r2 = await gemini.complete({ model: 'gemini-3.8-flash', system: 's', user: 'u', maxTokens: 300, effort: 'low', jsonSchema: { type: 'object' } });
    expect(r2.usage).toEqual({ inputTokens: 80, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(geminiParams).toMatchObject({ model: 'gemini-3.8-flash', config: { systemInstruction: 's', maxOutputTokens: 300, responseMimeType: 'application/json' } });
  });

  it('passes header keys and body models through the API server', async () => {
    const { orch, made } = withFactory();
    const server = createServer(createHandler(loadConfig(), { orchestrator: orch }));
    await new Promise<void>((r) => server.listen(0, r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const list = (await (await fetch(`${url}/api/providers`, { headers: { 'X-Anthropic-Key': 'sk-ant-x', 'X-ElevenLabs-Key': 'el' } })).json()) as { id: string; kind: string; configured: boolean }[];
      expect(list.find((p) => p.id === 'anthropic' && p.kind === 'text')?.configured).toBe(true);
      expect(list.find((p) => p.id === 'elevenlabs')?.configured).toBe(true);
      expect(list.find((p) => p.id === 'openai' && p.kind === 'text')?.configured).toBe(false);

      const info = await (await fetch(`${url}/api/orchestrator`, { headers: { 'X-Anthropic-Key': 'sk-ant-x' } })).json();
      expect(info.ready).toBe(true);
      expect(info.modelOptions.length).toBeGreaterThan(3);

      const res = await fetch(`${url}/api/story`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Anthropic-Key': 'sk-ant-x' },
        body: JSON.stringify({ context: { ...context, intent: 'teaser' }, text: { provider: 'orchestrator', model: 'auto' }, models: { live: 'claude-sonnet-5-5' } }),
      });
      const text = await res.text();
      expect(text).toMatch(/"model":"claude-sonnet-5-5"/);
      expect(made[0]).toMatchObject({ provider: 'anthropic', key: 'sk-ant-x' });
      expect(made[0].llm.calls[0].model).toBe('claude-sonnet-5-5');
      // The key is used, never echoed back or stored.
      expect(text).not.toMatch(/sk-ant-x/);
      expect(JSON.stringify(orch.ledger.summary())).not.toMatch(/sk-ant-x/);
    } finally {
      server.close();
    }
  });
});
