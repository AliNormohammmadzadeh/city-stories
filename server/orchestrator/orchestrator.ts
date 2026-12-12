import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import { buildPrompt, SYSTEM_PROMPT } from '../../shared/prompt';
import { toSentences } from '../../shared/sentences';
import { orientationLine, templateSentences } from '../../shared/template';
import type { ClientKeys, OrchestratorInfo, RoleModels, StoryRequestContext } from '../../shared/types';
import type { AiConfig } from '../config';
import { StoryCache, storyCacheKey, type CachedStory } from './cache';
import { orchestratorConfig, providerOfModel, type OrchestratorConfig, type Role, type RoleConfig } from './config';
import { CostLedger } from './costs';
import { AnthropicLlm, GeminiLlm, makeLlm, OpenAiLlm, type LlmClient, type LlmProvider, type LlmRequest, type LlmResult } from './llm';
import { GooglePlaces, haversine, OsmPlaces, Routes, type NearbyQuery, type PlacesProvider, type RealPlace, type RouteLeg } from './places';

/**
 * Routes every AI request in City Stories to the right model:
 *
 *   story    Claude Opus 5.5    full stop stories, written ahead of time and cached per stop
 *   live     Claude Haiku 5.5   anything during the walk: Q&A, "tell me more", turn / reroute lines, teasers
 *   review   Claude Sonnet 5.5  fact-checks (and translates) every story before it is cached
 *   planner  Claude Sonnet 5.5  tour director: picks and orders real places into a route
 *
 * Places come from OpenStreetMap or Google Places, so the models only ever
 * write about places that exist. Every call is priced in the CostLedger.
 * Without an Anthropic key it degrades to the offline template, never silence.
 */
export interface StoryRun {
  provider: 'orchestrator';
  /** Model that answered, or "cache" / "template". */
  model: string;
  role: Role | 'offline';
  cached: boolean;
  chunks: AsyncIterable<string>;
}

export interface TourRequest {
  lat: number;
  lng: number;
  radiusMeters?: number;
  minutes?: number;
  interests?: string[];
  city?: string;
  maxStops?: number;
}

export interface TourStop extends RealPlace {
  order: number;
  reason: string;
}

export interface TourPlan {
  title: string;
  intro: string;
  planner: string;
  stops: TourStop[];
  legs: RouteLeg[];
  totalMinutes: number;
  /** Same shape as public/locations.json, ready to drop into the app. */
  locations: { city?: string; locations: { id: string; order: number; name: string; lat: number; lng: number; radiusMeters: number; category?: string; facts: string[] }[] };
}

export interface OrchestratorDeps {
  cfg: OrchestratorConfig;
  /** Clients for the providers the server has keys for. None = offline template and nearest-first tours. */
  clients: Partial<Record<LlmProvider, LlmClient>>;
  ledger: CostLedger;
  cache: StoryCache;
  places: PlacesProvider;
  routes: Routes;
  /** Builds a client for a key typed into the app. */
  llmFactory?: (provider: LlmProvider, apiKey: string) => LlmClient;
  /** fetch for Google Places / Routes when the app sends its own Google key. */
  fetchImpl?: typeof fetch;
}

/** Per request: language, cancel signal, and the app's own model choices and test keys. */
export interface RequestOptions {
  language?: string;
  signal?: AbortSignal;
  keys?: ClientKeys;
  models?: RoleModels;
}

/** The role models one request runs with, and the client for each. */
interface Exec {
  roles: Record<Role, RoleConfig>;
  client(role: Role): LlmClient;
}

const ROLE_LABEL: Record<Role, string> = { story: 'stop stories', live: 'live answers', review: 'fact-check', planner: 'tour planner' };

const MINUTES_PER_STOP = 5;

export const REVIEW_SYSTEM = `You fact-check and polish spoken walking-tour stories for City Stories.

You get a brief (the only trusted source of facts) and a story another model wrote from it.
- Remove or soften any claim the brief does not support: dates, numbers, names, quotes, superlatives.
- Keep legends worded as legends ("people say", "the story goes").
- Keep it spoken: plain sentences, no lists, markdown, emojis or stage directions. Keep the length within about 10%.
- Do not add where the place is relative to the walker (left, right, ahead): the app adds that live.
- If a target language other than English is given, translate the final story into it, naturally, for listening.

Return the final story in "text" and one short line per change you made in "issues" (empty if none).`;

const REVIEW_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' }, issues: { type: 'array', items: { type: 'string' } } },
  required: ['text', 'issues'],
  additionalProperties: false,
};

export const PLANNER_SYSTEM = `You are the tour director for City Stories, an audio walking tour app.

Plan a walking tour from the candidate places you are given.
- Use only places from the candidate list, referenced by their exact id. Never invent or rename places.
- Order them as a sensible walking route that starts near the walker and does not double back.
- Fit the time budget: count about ${MINUTES_PER_STOP} minutes per stop plus walking at about 4.5 km/h.
- Prefer places that match the walker's interests, and a good mix otherwise.
- "reason" is one short sentence on why the stop is worth it, using only the facts given for it.`;

const PLANNER_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    intro: { type: 'string' },
    stops: {
      type: 'array',
      items: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
        required: ['id', 'reason'],
        additionalProperties: false,
      },
    },
  },
  required: ['title', 'intro', 'stops'],
  additionalProperties: false,
};

export class Orchestrator {
  readonly cfg: OrchestratorConfig;
  readonly ledger: CostLedger;
  readonly cache: StoryCache;
  private clients: Partial<Record<LlmProvider, LlmClient>>;
  private places: PlacesProvider;
  private routes: Routes;
  private llmFactory: (provider: LlmProvider, apiKey: string) => LlmClient;
  private fetchImpl: typeof fetch;
  private serverKeys: OrchestratorInfo['serverKeys'] = { anthropic: false, openai: false, gemini: false, elevenlabs: false, google: false };

  constructor(deps: OrchestratorDeps) {
    this.cfg = deps.cfg;
    this.clients = deps.clients;
    this.ledger = deps.ledger;
    this.cache = deps.cache;
    this.places = deps.places;
    this.routes = deps.routes;
    this.llmFactory = deps.llmFactory ?? makeLlm;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    for (const p of Object.keys(deps.clients) as LlmProvider[]) this.serverKeys[p] = true;
  }

  /** Wires the real services from ai.config.json and the environment. */
  static fromEnv(ai: AiConfig, env: NodeJS.ProcessEnv = process.env): Orchestrator {
    const cfg = orchestratorConfig(ai, env);
    const hasKey = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
    const orch = new Orchestrator({
      cfg,
      clients: {
        ...(hasKey ? { anthropic: new AnthropicLlm(new Anthropic()) } : {}),
        ...(env.OPENAI_API_KEY ? { openai: new OpenAiLlm(new OpenAI({ apiKey: env.OPENAI_API_KEY })) } : {}),
        ...(env.GEMINI_API_KEY ? { gemini: new GeminiLlm(new GoogleGenAI({ apiKey: env.GEMINI_API_KEY })) } : {}),
      },
      ledger: new CostLedger(cfg.pricing, cfg.ttsPricePer1kChars, env.COST_LOG_FILE ?? 'logs/model-costs.jsonl'),
      cache: new StoryCache(env.STORY_CACHE_DIR ?? 'story-cache'),
      places: cfg.places.provider === 'google' ? new GooglePlaces(fetch, env.GOOGLE_MAPS_API_KEY ?? '') : new OsmPlaces(),
      routes: new Routes(cfg.places.routes, fetch, env.GOOGLE_MAPS_API_KEY ?? ''),
    });
    orch.serverKeys = { ...orch.serverKeys, elevenlabs: !!env.ELEVENLABS_API_KEY, google: !!env.GOOGLE_MAPS_API_KEY };
    return orch;
  }

  /** True when the server has a key for the default models. */
  get ready(): boolean {
    return this.exec({}) !== null;
  }

  /** Ready for this request: some part's model has a key, from the server or the app. */
  readyFor(keys: ClientKeys = {}, models: RoleModels = {}): boolean {
    return this.exec({ keys, models }) !== null;
  }

  /** Role models for a request: the app's choice where it is an allowed model, else the default. */
  rolesFor(models: RoleModels = {}): Record<Role, RoleConfig> {
    const out = { ...this.cfg.roles };
    for (const role of Object.keys(out) as Role[]) {
      const m = models[role];
      if (m && this.cfg.modelOptions.some((o) => o.model === m)) out[role] = { ...out[role], model: m };
    }
    return out;
  }

  /** What runs where, for GET /api/orchestrator and the startup log. */
  describe(keys: ClientKeys = {}, models: RoleModels = {}): OrchestratorInfo {
    const ready = this.readyFor(keys, models);
    return {
      ready,
      mode: ready ? 'ai' : 'offline-template',
      language: this.cfg.language,
      roles: this.cfg.roles,
      modelOptions: this.cfg.modelOptions,
      places: this.cfg.places,
      narration: this.cfg.narration,
      serverKeys: this.serverKeys,
      cachedStories: this.cache.size,
    };
  }

  /**
   * Clients for one request: a key typed into the app wins over the server's
   * own. Null when no part has a key at all (then: offline template). A part
   * whose provider has no key fails with a message that says which key to add.
   */
  private exec(opts: RequestOptions): Exec | null {
    const roles = this.rolesFor(opts.models);
    const made = new Map<LlmProvider, LlmClient | null>();
    const get = (p: LlmProvider): LlmClient | null => {
      if (!made.has(p)) {
        const key = opts.keys?.[p];
        made.set(p, key ? this.llmFactory(p, key) : this.clients[p] ?? null);
      }
      return made.get(p)!;
    };
    const has = (p: LlmProvider) => !!opts.keys?.[p] || !!this.clients[p];
    const providerOf = (role: Role) => providerOfModel(roles[role].model);
    if (!(Object.keys(roles) as Role[]).some((r) => has(providerOf(r)))) return null;
    return {
      roles,
      client: (role) => {
        const c = get(providerOf(role));
        if (!c) throw new Error(`No API key set for ${providerOf(role)} (${ROLE_LABEL[role]} uses ${roles[role].model}). Add it in Settings.`);
        return c;
      },
    };
  }

  /** Google Places / Routes with the app's key when it sent one, else the server's setup. */
  private mapsFor(keys: ClientKeys = {}): { places: PlacesProvider; routes: Routes } {
    if (!keys.google) return { places: this.places, routes: this.routes };
    return { places: new GooglePlaces(this.fetchImpl, keys.google), routes: new Routes('google', this.fetchImpl, keys.google) };
  }

  /** Picks the model for a story request (same contexts the app already sends to /api/story). */
  async story(ctx: StoryRequestContext, opts: RequestOptions = {}): Promise<StoryRun> {
    const language = opts.language || this.cfg.language;
    const ex = this.exec(opts);
    if (!ex) return { provider: 'orchestrator', model: 'template', role: 'offline', cached: false, chunks: template(ctx) };

    if (ctx.intent === 'arrival') {
      const writer = ex.roles.story.model;
      const neutral: StoryRequestContext = { ...ctx, directionNeutral: true };
      const hit = this.cache.get(storyCacheKey(neutral, language, writer));
      if (hit) {
        this.ledger.recordCacheHit();
        const lines = ctx.directionNeutral || language !== 'en' ? hit.sentences : [orientationLine(ctx.place.name, ctx.direction), ...hit.sentences];
        return { provider: 'orchestrator', model: hit.writer, role: 'story', cached: true, chunks: words(lines) };
      }
      if (ctx.directionNeutral) {
        // Prefetch ahead of arrival: there is time to write, fact-check and cache it.
        const { story } = await this.pregenerate(ctx, { ...opts, language });
        return { provider: 'orchestrator', model: story.writer, role: 'story', cached: false, chunks: words(story.sentences) };
      }
      // Walker is already there and nothing is cached: stream from the story model at low effort.
      const { system, user } = buildPrompt(ctx);
      return {
        provider: 'orchestrator',
        model: writer,
        role: 'story',
        cached: false,
        chunks: this.streamRole(ex, 'story', { system: withLanguage(system, language), user, effort: 'low', maxTokens: 4000, signal: opts.signal }),
      };
    }

    // Everything said mid-walk (turns, teasers, wrap-ups, "tell me more") is the fast model's job.
    const { system, user } = buildPrompt(ctx);
    return {
      provider: 'orchestrator',
      model: ex.roles.live.model,
      role: 'live',
      cached: false,
      chunks: this.streamRole(ex, 'live', { system: withLanguage(system, language), user, signal: opts.signal }),
    };
  }

  /**
   * Writes a stop story with the story model, fact-checks / translates it with
   * the review model and caches it. Stories that could not be reviewed are
   * returned but not cached.
   */
  async pregenerate(
    ctx: StoryRequestContext,
    opts: RequestOptions & { force?: boolean } = {},
  ): Promise<{ story: CachedStory; cached: boolean; fromCache: boolean }> {
    const ex = this.exec(opts);
    if (!ex) throw new Error('Pre-generating stories needs ANTHROPIC_API_KEY.');
    const language = opts.language || this.cfg.language;
    const writer = ex.roles.story.model;
    const neutral: StoryRequestContext = { ...ctx, intent: 'arrival', directionNeutral: true };
    const key = storyCacheKey(neutral, language, writer);
    const hit = opts.force ? undefined : this.cache.get(key);
    if (hit) {
      this.ledger.recordCacheHit();
      return { story: hit, cached: true, fromCache: true };
    }

    const brief = buildPrompt(neutral);
    const draft = await this.callRole(ex, 'story', { ...brief, signal: opts.signal });

    let text = draft.text.trim();
    let reviewer: string | null = null;
    let issues: string[] = [];
    try {
      const review = await this.callRole(ex, 'review', {
        system: REVIEW_SYSTEM,
        user: `Target language: ${language}\n\n<brief>\n${brief.user}\n</brief>\n\n<story>\n${text}\n</story>`,
        jsonSchema: REVIEW_SCHEMA,
        signal: opts.signal,
      });
      const parsed = JSON.parse(review.text) as { text?: unknown; issues?: unknown };
      if (typeof parsed.text !== 'string' || !parsed.text.trim()) throw new Error('Review returned no story text');
      text = parsed.text.trim();
      issues = Array.isArray(parsed.issues) ? parsed.issues.filter((i): i is string => typeof i === 'string') : [];
      reviewer = review.model;
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      console.warn(`Review of "${ctx.place.name}" failed, story not cached: ${(err as Error).message}`);
    }

    const sentences: string[] = [];
    for await (const s of toSentences(once(text))) sentences.push(s);
    const story: CachedStory = {
      key,
      placeId: ctx.place.id,
      placeName: ctx.place.name,
      language,
      writer: draft.model,
      reviewer,
      text,
      sentences,
      issues,
      createdAt: new Date().toISOString(),
    };
    if (reviewer) this.cache.set(story);
    return { story, cached: !!reviewer, fromCache: false };
  }

  /** Live Q&A at a place: fast model, answers only from the place's brief. */
  ask(ctx: StoryRequestContext, question: string, opts: RequestOptions = {}): StoryRun {
    const q = question.trim().slice(0, 500);
    const ex = this.exec(opts);
    if (!ex) {
      return {
        provider: 'orchestrator',
        model: 'template',
        role: 'offline',
        cached: false,
        chunks: words(["I can't answer questions without the story server's AI right now.", ...ctx.place.facts.slice(0, 1)]),
      };
    }
    const { user } = buildPrompt({ ...ctx, intent: ctx.intent === 'arrival' ? 'deep-dive' : ctx.intent });
    const system = `${SYSTEM_PROMPT}

The walker has asked you a question. Answer it in under 60 spoken words using the brief. If the brief does not cover it, say honestly that you don't know rather than guessing.`;
    return {
      provider: 'orchestrator',
      model: ex.roles.live.model,
      role: 'live',
      cached: false,
      chunks: this.streamRole(ex, 'live', {
        system: withLanguage(system, opts.language || this.cfg.language),
        user: `${user}\n\nThe walker asks: "${q}"`,
        signal: opts.signal,
      }),
    };
  }

  findPlaces(q: NearbyQuery, opts: RequestOptions = {}): Promise<RealPlace[]> {
    return this.mapsFor(opts.keys).places.nearby(q, opts.signal);
  }

  /** Tour director: real places from the map, chosen and ordered by the planner model. */
  async planTour(req: TourRequest, opts: RequestOptions = {}): Promise<TourPlan> {
    const signal = opts.signal;
    const maps = this.mapsFor(opts.keys);
    const ex = this.exec(opts);
    const minutes = clamp(req.minutes ?? 60, 10, 480);
    const maxStops = clamp(req.maxStops ?? 8, 1, 20);
    const candidates = await maps.places.nearby({ lat: req.lat, lng: req.lng, radiusMeters: clamp(req.radiusMeters ?? 800, 100, 5000), limit: 30 }, signal);
    if (!candidates.length) throw new Error('No real places found near this point. Try a bigger radius.');
    const byId = new Map(candidates.map((c) => [c.id, c]));

    let title = `Walk near ${req.city ?? 'you'}`;
    let intro = '';
    let planner = 'nearest-first';
    let picked: { place: RealPlace; reason: string }[] = [];

    if (ex) {
      try {
        const list = candidates
          .map((c) => `${c.id} | ${c.name} | ${c.category ?? 'place'} | ${c.distanceMeters ?? '?'} m from start${c.facts.length ? ` | ${c.facts.join(' ')}` : ''}`)
          .join('\n');
        const res = await this.callRole(ex, 'planner', {
          system: PLANNER_SYSTEM,
          user: `City: ${req.city ?? 'unknown'}\nStart: ${req.lat.toFixed(5)}, ${req.lng.toFixed(5)}\nTime budget: ${minutes} minutes\nAt most ${maxStops} stops\nInterests: ${req.interests?.length ? req.interests.join(', ') : 'none given'}\n\nCandidates (id | name | kind | distance | facts):\n${list}`,
          jsonSchema: PLANNER_SCHEMA,
          signal,
        });
        const plan = JSON.parse(res.text) as { title?: string; intro?: string; stops?: { id: string; reason: string }[] };
        const seen = new Set<string>();
        for (const s of plan.stops ?? []) {
          const place = byId.get(s.id);
          // Real places only: anything not in the map data is dropped.
          if (!place || seen.has(s.id)) continue;
          seen.add(s.id);
          picked.push({ place, reason: s.reason ?? '' });
        }
        picked = picked.slice(0, maxStops);
        if (picked.length) {
          title = plan.title?.trim() || title;
          intro = plan.intro?.trim() || '';
          planner = res.model;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        console.warn(`Tour planner failed, using nearest-first: ${(err as Error).message}`);
        picked = [];
      }
    }
    if (!picked.length) picked = nearestFirst(req, candidates, minutes, maxStops).map((place) => ({ place, reason: place.category ? `A ${place.category} close to your route.` : 'Close to your route.' }));

    const stops: TourStop[] = picked.map((p, i) => ({ ...p.place, order: i + 1, reason: p.reason }));
    const legs = await maps.routes.legs(stops, signal);
    const totalMinutes = Math.round(legs.reduce((s, l) => s + l.durationSeconds, 0) / 60 + stops.length * MINUTES_PER_STOP);
    return {
      title,
      intro,
      planner,
      stops,
      legs,
      totalMinutes,
      locations: {
        city: req.city,
        locations: stops.map((s) => ({ id: s.id.replace(/[^A-Za-z0-9-]/g, '-'), order: s.order, name: s.name, lat: s.lat, lng: s.lng, radiusMeters: 35, category: s.category, facts: s.facts })),
      },
    };
  }

  // ---- model calls, each one priced ----

  private request(ex: Exec, role: Role, r: Partial<LlmRequest> & { system: string; user: string }): LlmRequest {
    const rc = ex.roles[role];
    return { model: rc.model, effort: rc.effort, maxTokens: rc.maxTokens, ...r };
  }

  private async callRole(ex: Exec, role: Role, r: Partial<LlmRequest> & { system: string; user: string }): Promise<LlmResult> {
    const res = await ex.client(role).complete(this.request(ex, role, r));
    this.ledger.recordLlm(role, res.model, res.usage, providerOfModel(ex.roles[role].model));
    return res;
  }

  private streamRole(ex: Exec, role: Role, r: Partial<LlmRequest> & { system: string; user: string }): AsyncIterable<string> {
    const client = ex.client(role);
    return client.stream(this.request(ex, role, r), (res) => this.ledger.recordLlm(role, res.model, res.usage, providerOfModel(ex.roles[role].model)));
  }
}

function withLanguage(system: string, language: string): string {
  return language === 'en' ? system : `${system}\n\nSpeak in the language with code "${language}", naturally, for listening.`;
}

async function* template(ctx: StoryRequestContext): AsyncIterable<string> {
  for (const s of templateSentences(ctx)) yield s + ' ';
}

async function* words(lines: string[]): AsyncIterable<string> {
  for (const l of lines) yield l + ' ';
}

async function* once(text: string): AsyncIterable<string> {
  yield text;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(n) ? n : lo));
}

/** Without a planner model: greedy nearest-next walk that fits the time budget. */
function nearestFirst(start: { lat: number; lng: number }, all: RealPlace[], minutes: number, maxStops: number): RealPlace[] {
  const left = [...all];
  const out: RealPlace[] = [];
  let at = start;
  let used = 0;
  while (left.length && out.length < maxStops) {
    left.sort((a, b) => haversine(at, a) - haversine(at, b));
    const next = left.shift()!;
    const walk = (haversine(at, next) * 1.3) / 1.3 / 60;
    if (out.length && used + walk + MINUTES_PER_STOP > minutes) break;
    used += walk + MINUTES_PER_STOP;
    out.push(next);
    at = next;
  }
  return out;
}
