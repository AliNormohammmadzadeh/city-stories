import type { AiConfig } from '../config';

/** The jobs the orchestrator hands to a model. */
export type Role = 'story' | 'live' | 'review' | 'planner';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface RoleConfig {
  model: string;
  effort: Effort;
  maxTokens: number;
}

/** US dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface OrchestratorConfig {
  roles: Record<Role, RoleConfig>;
  pricing: Record<string, ModelPrice>;
  /** Optional: US dollars per 1,000 characters for each voice provider, for the cost log. */
  ttsPricePer1kChars: Record<string, number>;
  /** Language stories are told in. Stories are written in English and translated by the review model. */
  language: string;
  places: { provider: 'osm' | 'google'; routes: 'google' | 'estimate' };
  narration: { provider: string; fallback: string };
}

export const DEFAULT_ORCHESTRATOR: OrchestratorConfig = {
  roles: {
    story: { model: 'claude-opus-5-5', effort: 'high', maxTokens: 16000 },
    live: { model: 'claude-haiku-5-5', effort: 'low', maxTokens: 2000 },
    review: { model: 'claude-sonnet-5-5', effort: 'medium', maxTokens: 8000 },
    planner: { model: 'claude-sonnet-5-5', effort: 'medium', maxTokens: 8000 },
  },
  pricing: {},
  ttsPricePer1kChars: {},
  language: 'en',
  places: { provider: 'osm', routes: 'estimate' },
  narration: { provider: 'elevenlabs', fallback: 'browser' },
};

const ROLE_ENV: Record<Role, string> = {
  story: 'ORCH_STORY_MODEL',
  live: 'ORCH_LIVE_MODEL',
  review: 'ORCH_REVIEW_MODEL',
  planner: 'ORCH_PLANNER_MODEL',
};

/**
 * Orchestrator settings: defaults, then the "orchestrator" block of
 * ai.config.json, then environment variables (model ids, language, places).
 */
export function orchestratorConfig(cfg: Pick<AiConfig, 'orchestrator'>, env: NodeJS.ProcessEnv = process.env): OrchestratorConfig {
  const raw = (cfg.orchestrator ?? {}) as Partial<OrchestratorConfig>;
  const roles = {} as Record<Role, RoleConfig>;
  for (const role of Object.keys(DEFAULT_ORCHESTRATOR.roles) as Role[]) {
    roles[role] = { ...DEFAULT_ORCHESTRATOR.roles[role], ...(raw.roles?.[role] ?? {}) };
    const fromEnv = env[ROLE_ENV[role]]?.trim();
    if (fromEnv) roles[role].model = fromEnv;
  }
  const places = { ...DEFAULT_ORCHESTRATOR.places, ...(raw.places ?? {}) };
  if (env.PLACES_PROVIDER === 'osm' || env.PLACES_PROVIDER === 'google') places.provider = env.PLACES_PROVIDER;
  if (env.ROUTES_PROVIDER === 'google' || env.ROUTES_PROVIDER === 'estimate') places.routes = env.ROUTES_PROVIDER;
  return {
    roles,
    pricing: { ...DEFAULT_ORCHESTRATOR.pricing, ...(raw.pricing ?? {}) },
    ttsPricePer1kChars: { ...(raw.ttsPricePer1kChars ?? {}) },
    language: env.STORY_LANGUAGE?.trim() || raw.language || DEFAULT_ORCHESTRATOR.language,
    places,
    narration: { ...DEFAULT_ORCHESTRATOR.narration, ...(raw.narration ?? {}) },
  };
}
