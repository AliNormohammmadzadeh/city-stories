import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { buildPrompt } from '../shared/prompt';
import { toSentences } from '../shared/sentences';
import type { ClientKeys, RoleModels, StoryEvent, StoryRequestContext, TextModelChoice, VoiceChoice } from '../shared/types';
import { isConfigured, keyFor, providerList, type AiConfig } from './config';
import { KEY_HEADERS, requestKeys } from './keys';
import { Orchestrator, type StoryRun, type TourRequest } from './orchestrator/orchestrator';
import { realtimeProviders } from './providers/realtime';
import { textProviders } from './providers/text';
import { ttsProviders } from './providers/tts';

/**
 * API routes. Plain node:http so there is nothing framework-specific to learn.
 *   GET  /api/providers          which providers/models/voices exist and which have keys
 *   POST /api/prompt             { context } → the exact prompt (for the playground)
 *   POST /api/story              { context, text } → Server-Sent Events, one per sentence
 *   POST /api/tts                { text, voice } → audio
 *   POST /api/realtime/session   { context, provider, model, voice } → short-lived key for live voice
 *   POST /api/trips/:id          field-test trip log → saved to TRIPS_DIR (default ./trips)
 * Orchestrator (text provider "orchestrator" picks the model per request, see server/orchestrator/):
 *   GET  /api/orchestrator       which model does which job, models each part can switch to, places source
 *
 * API keys typed into the app's Settings arrive in X-Anthropic-Key, X-OpenAI-Key, X-Gemini-Key,
 * X-ElevenLabs-Key and X-Google-Maps-Key, are used for that request only and are never stored.
 * The app's per-part model choice arrives as "models" in the JSON body (or X-Role-Models on GETs).
 *   POST /api/ask                { context, question, language? } → Server-Sent Events, live Q&A (fast model)
 *   POST /api/pregenerate        { context, language?, force? } → write + fact-check + cache one stop story
 *   GET  /api/places?lat&lng&radius  real places nearby (OpenStreetMap or Google Places)
 *   POST /api/plan               { lat, lng, minutes?, radiusMeters?, interests?, city? } → tour from real places
 *   GET  /api/costs              cost per model and per role since the server started
 */
export function createHandler(cfg: AiConfig, deps: { orchestrator?: Orchestrator } = {}) {
  const orch = deps.orchestrator ?? Orchestrator.fromEnv(cfg);
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // The native app loads from https://localhost (Android) or capacitor://localhost (iOS), so allow cross-origin calls.
    const origin = req.headers.origin;
    const allowed = (process.env.ALLOWED_ORIGINS ?? 'https://localhost,capacitor://localhost,http://localhost:5173,https://localhost:5173')
      .split(',')
      .map((o) => o.trim());
    if (origin && (allowed.includes('*') || allowed.includes(origin))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', ['Content-Type', 'X-Trip-Token', 'X-Role-Models', ...Object.values(KEY_HEADERS)].join(', '));
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return void res.end();
    }
    const keys = requestKeys(req);
    try {
      if (req.method === 'GET' && url.pathname === '/api/providers') return json(res, 200, providerList(cfg, process.env, keys));
      if (req.method === 'POST' && url.pathname === '/api/prompt') {
        const { context } = (await body(req)) as { context: StoryRequestContext };
        return json(res, 200, buildPrompt(context));
      }
      if (req.method === 'POST' && url.pathname === '/api/story') return await story(req, res, cfg, orch, keys);
      if (req.method === 'POST' && url.pathname === '/api/tts') return await tts(req, res, cfg, orch, keys);
      if (req.method === 'GET' && url.pathname === '/api/orchestrator') return json(res, 200, orch.describe(keys, headerModels(req)));
      if (req.method === 'GET' && url.pathname === '/api/costs') return json(res, 200, orch.ledger.summary());
      if (req.method === 'POST' && url.pathname === '/api/ask') return await ask(req, res, orch, keys);
      if (req.method === 'POST' && url.pathname === '/api/pregenerate') return await pregenerate(req, res, orch, keys);
      if (req.method === 'GET' && url.pathname === '/api/places') return await places(url, res, orch, keys);
      if (req.method === 'POST' && url.pathname === '/api/plan') return await plan(req, res, orch, keys);
      if (req.method === 'POST' && url.pathname === '/api/realtime/session') return await realtime(req, res, cfg, keys);
      const trip = url.pathname.match(/^\/api\/trips\/([A-Za-z0-9-]{8,80})$/);
      if (req.method === 'POST' && trip) return await saveTrip(req, res, trip[1]);
      json(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
      else res.end();
    }
  };
}

/** The app's per-part model choice on GET requests. */
function headerModels(req: IncomingMessage): RoleModels {
  try {
    const v = req.headers['x-role-models'];
    return v ? (JSON.parse(Array.isArray(v) ? v[0] : v) as RoleModels) : {};
  } catch {
    return {};
  }
}

async function story(req: IncomingMessage, res: ServerResponse, cfg: AiConfig, orch: Orchestrator, keys: ClientKeys): Promise<void> {
  const { context, text, language, models } = (await body(req)) as { context: StoryRequestContext; text?: TextModelChoice; language?: string; models?: RoleModels };
  const providerId = text?.provider ?? 'template';
  if (providerId === 'orchestrator') {
    const abort = abortOnClose(res);
    // Pre-generation (prefetch) can take a while; keep the request open and stream once ready.
    let run: StoryRun;
    try {
      run = await orch.story(context, { language, signal: abort.signal, keys, models });
    } catch (err) {
      if (abort.signal.aborted) return void res.end();
      throw err;
    }
    return streamSentences(res, abort, run.chunks, { type: 'meta', provider: run.provider, model: run.cached ? `${run.model} (cached)` : run.model, prompt: buildPrompt(context) });
  }
  const provider = textProviders[providerId];
  if (!provider || !cfg.text[providerId]) return json(res, 400, { error: `Unknown text provider "${providerId}"` });
  if (!isConfigured(providerId, process.env, keys)) return json(res, 400, { error: `No API key set for ${providerId}` });
  const model = text?.model || cfg.text[providerId].default;
  const abort = abortOnClose(res);
  const prompt = buildPrompt(context);
  const chunks = provider.stream({ ...prompt, model, context, signal: abort.signal, apiKey: keys[providerId as keyof ClientKeys] });
  return streamSentences(res, abort, chunks, { type: 'meta', provider: providerId, model, prompt });
}

function abortOnClose(res: ServerResponse): AbortController {
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  return abort;
}

/** Streams text chunks to the client as Server-Sent Events, one per sentence. */
async function streamSentences(res: ServerResponse, abort: AbortController, chunks: AsyncIterable<string>, meta: StoryEvent): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const send = (e: StoryEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  send(meta);
  const t0 = Date.now();
  let first: number | null = null;
  try {
    for await (const sentence of toSentences(chunks)) {
      const ms = Date.now() - t0;
      first ??= ms;
      send({ type: 'sentence', text: sentence, ms });
    }
    send({ type: 'done', ms: Date.now() - t0, firstSentenceMs: first });
  } catch (err) {
    if (!abort.signal.aborted) send({ type: 'error', message: (err as Error).message });
  }
  res.end();
}

async function ask(req: IncomingMessage, res: ServerResponse, orch: Orchestrator, keys: ClientKeys): Promise<void> {
  const { context, question, language, models } = (await body(req)) as { context: StoryRequestContext; question?: string; language?: string; models?: RoleModels };
  if (!context?.place || !question?.trim()) return json(res, 400, { error: 'Need context and question' });
  const abort = abortOnClose(res);
  const run = orch.ask(context, question, { language, signal: abort.signal, keys, models });
  return streamSentences(res, abort, run.chunks, { type: 'meta', provider: run.provider, model: run.model, prompt: buildPrompt(context) });
}

async function pregenerate(req: IncomingMessage, res: ServerResponse, orch: Orchestrator, keys: ClientKeys): Promise<void> {
  const { context, language, force, models } = (await body(req)) as { context: StoryRequestContext; language?: string; force?: boolean; models?: RoleModels };
  if (!context?.place) return json(res, 400, { error: 'Need context' });
  if (!orch.readyFor(keys, models)) return json(res, 400, { error: 'No API key set for the story model. Add it in Settings.' });
  json(res, 200, await orch.pregenerate(context, { language, force, keys, models }));
}

async function places(url: URL, res: ServerResponse, orch: Orchestrator, keys: ClientKeys): Promise<void> {
  const lat = Number(url.searchParams.get('lat'));
  const lng = Number(url.searchParams.get('lng'));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || url.searchParams.get('lat') === null || url.searchParams.get('lng') === null) {
    return json(res, 400, { error: 'Need lat and lng' });
  }
  const radiusMeters = Math.min(5000, Math.max(50, Number(url.searchParams.get('radius') ?? 500) || 500));
  json(res, 200, await orch.findPlaces({ lat, lng, radiusMeters, limit: 40 }, { keys }));
}

async function plan(req: IncomingMessage, res: ServerResponse, orch: Orchestrator, keys: ClientKeys): Promise<void> {
  const r = (await body(req)) as TourRequest & { models?: RoleModels };
  if (!Number.isFinite(r?.lat) || !Number.isFinite(r?.lng)) return json(res, 400, { error: 'Need lat and lng' });
  json(res, 200, await orch.planTour(r, { keys, models: r.models }));
}

async function tts(req: IncomingMessage, res: ServerResponse, cfg: AiConfig, orch: Orchestrator, keys: ClientKeys): Promise<void> {
  const { text, voice } = (await body(req)) as { text: string; voice: VoiceChoice };
  const provider = ttsProviders[voice?.provider];
  if (!provider || !cfg.tts[voice.provider]) return json(res, 400, { error: `Unknown voice provider "${voice?.provider}"` });
  if (!isConfigured(voice.provider, process.env, keys)) return json(res, 400, { error: `No API key set for ${voice.provider}` });
  if (!text?.trim()) return json(res, 400, { error: 'No text' });
  const abort = abortOnClose(res);
  const model = voice.model || cfg.tts[voice.provider].default;
  const out = await provider.synthesize({
    text,
    model,
    voice: voice.voice || cfg.tts[voice.provider].defaultVoice || '',
    instructions: voice.instructions,
    signal: abort.signal,
    apiKey: keys[voice.provider as keyof ClientKeys],
  });
  orch.ledger.recordTts(voice.provider, model, text.length);
  res.writeHead(200, { 'Content-Type': out.mime, 'Cache-Control': 'no-store' });
  if (out.body instanceof Uint8Array) return void res.end(out.body);
  const reader = out.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    res.write(value);
  }
  res.end();
}

async function realtime(req: IncomingMessage, res: ServerResponse, cfg: AiConfig, keys: ClientKeys): Promise<void> {
  const { context, provider: id, model, voice } = (await body(req)) as {
    context: StoryRequestContext;
    provider: string;
    model?: string;
    voice?: string;
  };
  const provider = realtimeProviders[id];
  const entry = cfg.realtime[id];
  if (!provider || !entry) return json(res, 400, { error: `Unknown realtime provider "${id}"` });
  if (!isConfigured(id, process.env, keys)) return json(res, 400, { error: `No API key set for ${id}` });
  const prompt = buildPrompt(context);
  const instructions = `${prompt.system}\n\nYou are in a live voice conversation. Start by telling the story, then answer the walker's questions briefly. Keep replies under 40 words unless asked for more.\n\n${prompt.user}`;
  json(res, 200, await provider.createSession({ model: model || entry.default, voice: voice || entry.defaultVoice || '', instructions, apiKey: keyFor(id, keys) }));
}

async function saveTrip(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  const token = process.env.TRIP_UPLOAD_TOKEN;
  if (token && req.headers['x-trip-token'] !== token) return json(res, 401, { error: 'Bad trip token' });
  const data = (await body(req, 40_000_000)) as { version?: number; events?: unknown };
  if (data?.version !== 1 || !Array.isArray(data.events)) return json(res, 400, { error: 'Not a trip log' });
  const dir = resolve(process.env.TRIPS_DIR ?? 'trips');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.json`), JSON.stringify(data));
  json(res, 200, { saved: `${id}.json`, events: data.events.length });
}

function json(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage, maxBytes = 1_000_000): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > maxBytes) throw new Error('Request too large');
    chunks.push(c as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
