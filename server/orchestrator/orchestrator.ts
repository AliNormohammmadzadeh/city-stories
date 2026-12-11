import Anthropic from '@anthropic-ai/sdk';
import { buildPrompt, SYSTEM_PROMPT } from '../../shared/prompt';
import { toSentences } from '../../shared/sentences';
import { orientationLine, templateSentences } from '../../shared/template';
import type { StoryRequestContext } from '../../shared/types';
import type { AiConfig } from '../config';
import { StoryCache, storyCacheKey, type CachedStory } from './cache';
import { orchestratorConfig, type OrchestratorConfig, type Role } from './config';
import { CostLedger } from './costs';
import { AnthropicLlm, type LlmClient, type LlmRequest, type LlmResult } from './llm';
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
  /** null = no Anthropic key: offline template and nearest-first tours. */
  llm: LlmClient | null;
  ledger: CostLedger;
  cache: StoryCache;
  places: PlacesProvider;
  routes: Routes;
}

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
  private llm: LlmClient | null;
  private places: PlacesProvider;
  private routes: Routes;

  constructor(deps: OrchestratorDeps) {
    this.cfg = deps.cfg;
    this.llm = deps.llm;
    this.ledger = deps.ledger;
    this.cache = deps.cache;
    this.places = deps.places;
    this.routes = deps.routes;
  }

  /** Wires the real services from ai.config.json and the environment. */
  static fromEnv(ai: AiConfig, env: NodeJS.ProcessEnv = process.env): Orchestrator {
    const cfg = orchestratorConfig(ai, env);
    const hasKey = !!(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
    return new Orchestrator({
      cfg,
      llm: hasKey ? new AnthropicLlm(new Anthropic()) : null,
      ledger: new CostLedger(cfg.pricing, cfg.ttsPricePer1kChars, env.COST_LOG_FILE ?? 'logs/model-costs.jsonl'),
      cache: new StoryCache(env.STORY_CACHE_DIR ?? 'story-cache'),
      places: cfg.places.provider === 'google' ? new GooglePlaces(fetch, env.GOOGLE_MAPS_API_KEY ?? '') : new OsmPlaces(),
      routes: new Routes(cfg.places.routes, fetch, env.GOOGLE_MAPS_API_KEY ?? ''),
    });
  }

  get ready(): boolean {
    return this.llm !== null;
  }

  /** What runs where, for GET /api/orchestrator and the startup log. */
  describe() {
    return {
      ready: this.ready,
      mode: this.ready ? 'ai' : 'offline-template',
      language: this.cfg.language,
      roles: this.cfg.roles,
      places: this.cfg.places,
      narration: this.cfg.narration,
      cachedStories: this.cache.size,
    };
  }

  /** Picks the model for a story request (same contexts the app already sends to /api/story). */
  async story(ctx: StoryRequestContext, opts: { language?: string; signal?: AbortSignal } = {}): Promise<StoryRun> {
    const language = opts.language || this.cfg.language;
    if (!this.llm) return { provider: 'orchestrator', model: 'template', role: 'offline', cached: false, chunks: template(ctx) };

    if (ctx.intent === 'arrival') {
      const writer = this.cfg.roles.story.model;
      const neutral: StoryRequestContext = { ...ctx, directionNeutral: true };
      const hit = this.cache.get(storyCacheKey(neutral, language, writer));
      if (hit) {
        this.ledger.recordCacheHit();
        const lines = ctx.directionNeutral || language !== 'en' ? hit.sentences : [orientationLine(ctx.place.name, ctx.direction), ...hit.sentences];
        return { provider: 'orchestrator', model: hit.writer, role: 'story', cached: true, chunks: words(lines) };
      }
      if (ctx.directionNeutral) {
        // Prefetch ahead of arrival: there is time to write, fact-check and cache it.
        const { story } = await this.pregenerate(ctx, { language, signal: opts.signal });
        return { provider: 'orchestrator', model: story.writer, role: 'story', cached: false, chunks: words(story.sentences) };
      }
      // Walker is already there and nothing is cached: stream from the story model at low effort.
      const { system, user } = buildPrompt(ctx);
      return {
        provider: 'orchestrator',
        model: writer,
        role: 'story',
        cached: false,
        chunks: this.streamRole('story', { system: withLanguage(system, language), user, effort: 'low', maxTokens: 4000, signal: opts.signal }),
      };
    }

    // Everything said mid-walk (turns, teasers, wrap-ups, "tell me more") is the fast model's job.
    const { system, user } = buildPrompt(ctx);
    return {
      provider: 'orchestrator',
      model: this.cfg.roles.live.model,
      role: 'live',
      cached: false,
      chunks: this.streamRole('live', { system: withLanguage(system, language), user, signal: opts.signal }),
    };
  }

  /**
   * Writes a stop story with the story model, fact-checks / translates it with
   * the review model and caches it. Stories that could not be reviewed are
   * returned but not cached.
   */
  async pregenerate(
    ctx: StoryRequestContext,
    opts: { language?: string; signal?: AbortSignal; force?: boolean } = {},
  ): Promise<{ story: CachedStory; cached: boolean; fromCache: boolean }> {
    if (!this.llm) throw new Error('Pre-generating stories needs ANTHROPIC_API_KEY.');
    const language = opts.language || this.cfg.language;
    const writer = this.cfg.roles.story.model;
    const neutral: StoryRequestContext = { ...ctx, intent: 'arrival', directionNeutral: true };
    const key = storyCacheKey(neutral, language, writer);
    const hit = opts.force ? undefined : this.cache.get(key);
    if (hit) {
      this.ledger.recordCacheHit();
      return { story: hit, cached: true, fromCache: true };
    }

    const brief = buildPrompt(neutral);
    const draft = await this.callRole('story', { ...brief, signal: opts.signal });

    let text = draft.text.trim();
    let reviewer: string | null = null;
    let issues: string[] = [];
    try {
      const review = await this.callRole('review', {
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
  ask(ctx: StoryRequestContext, question: string, opts: { language?: string; signal?: AbortSignal } = {}): StoryRun {
    const q = question.trim().slice(0, 500);
    if (!this.llm) {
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
      model: this.cfg.roles.live.model,
      role: 'live',
      cached: false,
      chunks: this.streamRole('live', {
        system: withLanguage(system, opts.language || this.cfg.language),
        user: `${user}\n\nThe walker asks: "${q}"`,
        signal: opts.signal,
      }),
    };
  }

  findPlaces(q: NearbyQuery, signal?: AbortSignal): Promise<RealPlace[]> {
    return this.places.nearby(q, signal);
  }

  /** Tour director: real places from the map, chosen and ordered by the planner model. */
  async planTour(req: TourRequest, signal?: AbortSignal): Promise<TourPlan> {
    const minutes = clamp(req.minutes ?? 60, 10, 480);
    const maxStops = clamp(req.maxStops ?? 8, 1, 20);
    const candidates = await this.places.nearby({ lat: req.lat, lng: req.lng, radiusMeters: clamp(req.radiusMeters ?? 800, 100, 5000), limit: 30 }, signal);
    if (!candidates.length) throw new Error('No real places found near this point. Try a bigger radius.');
    const byId = new Map(candidates.map((c) => [c.id, c]));

    let title = `Walk near ${req.city ?? 'you'}`;
    let intro = '';
    let planner = 'nearest-first';
    let picked: { place: RealPlace; reason: string }[] = [];

    if (this.llm) {
      try {
        const list = candidates
          .map((c) => `${c.id} | ${c.name} | ${c.category ?? 'place'} | ${c.distanceMeters ?? '?'} m from start${c.facts.length ? ` | ${c.facts.join(' ')}` : ''}`)
          .join('\n');
        const res = await this.callRole('planner', {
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
    const legs = await this.routes.legs(stops, signal);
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

  private request(role: Role, r: Partial<LlmRequest> & { system: string; user: string }): LlmRequest {
    const rc = this.cfg.roles[role];
    return { model: rc.model, effort: rc.effort, maxTokens: rc.maxTokens, ...r };
  }

  private async callRole(role: Role, r: Partial<LlmRequest> & { system: string; user: string }): Promise<LlmResult> {
    const res = await this.llm!.complete(this.request(role, r));
    this.ledger.recordLlm(role, res.model, res.usage);
    return res;
  }

  private streamRole(role: Role, r: Partial<LlmRequest> & { system: string; user: string }): AsyncIterable<string> {
    return this.llm!.stream(this.request(role, r), (res) => this.ledger.recordLlm(role, res.model, res.usage));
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
