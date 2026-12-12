import type { OrchestratorRole } from '../../shared/types';
import type { AiConfig } from '../config';
import type { LlmProvider } from './llm';

/** The jobs the orchestrator hands to a model. */
export type Role = OrchestratorRole;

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

export interface ModelOption {
  model: string;
  provider: LlmProvider;
}

export const LLM_PROVIDERS: LlmProvider[] = ['anthropic', 'openai', 'gemini'];

export interface OrchestratorConfig {
  roles: Record<Role, RoleConfig>;
  /** Models any part can be switched to from the app's Settings, from every text provider. Anything else is ignored. */
  modelOptions: ModelOption[];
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
  modelOptions: [],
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
export function orchestratorConfig(cfg: Pick<AiConfig, 'orchestrator' | 'text'>, env: NodeJS.ProcessEnv = process.env): OrchestratorConfig {
  const raw = (cfg.orchestrator ?? {}) as Partial<Omit<OrchestratorConfig, 'modelOptions'>> & { modelOptions?: string[] };
  const roles = {} as Record<Role, RoleConfig>;
  for (const role of Object.keys(DEFAULT_ORCHESTRATOR.roles) as Role[]) {
    roles[role] = { ...DEFAULT_ORCHESTRATOR.roles[role], ...(raw.roles?.[role] ?? {}) };
    const fromEnv = env[ROLE_ENV[role]]?.trim();
    if (fromEnv) roles[role].model = fromEnv;
  }
  const places = { ...DEFAULT_ORCHESTRATOR.places, ...(raw.places ?? {}) };
  if (env.PLACES_PROVIDER === 'osm' || env.PLACES_PROVIDER === 'google') places.provider = env.PLACES_PROVIDER;
  if (env.ROUTES_PROVIDER === 'google' || env.ROUTES_PROVIDER === 'estimate') places.routes = env.ROUTES_PROVIDER;
  // Claude models from orchestrator.modelOptions, then every model the other text providers list.
  const modelOptions: ModelOption[] = [];
  const add = (model: string, provider: LlmProvider) => {
    if (!modelOptions.some((o) => o.model === model)) modelOptions.push({ model, provider });
  };
  for (const m of raw.modelOptions ?? cfg.text?.anthropic?.models ?? []) add(m, providerOfModel(m));
  for (const p of LLM_PROVIDERS) for (const m of cfg.text?.[p]?.models ?? []) add(m, p);
  for (const r of Object.values(roles)) add(r.model, providerOfModel(r.model));
  return {
    roles,
    modelOptions,
    pricing: { ...DEFAULT_ORCHESTRATOR.pricing, ...(raw.pricing ?? {}) },
    ttsPricePer1kChars: { ...(raw.ttsPricePer1kChars ?? {}) },
    language: env.STORY_LANGUAGE?.trim() || raw.language || DEFAULT_ORCHESTRATOR.language,
    places,
    narration: { ...DEFAULT_ORCHESTRATOR.narration, ...(raw.narration ?? {}) },
  };
}

/** Which API a model id belongs to. */
export function providerOfModel(model: string): LlmProvider {
  if (/^gemini/.test(model)) return 'gemini';
  if (/^(gpt|o\d|chatgpt)/.test(model)) return 'openai';
  return 'anthropic';
}
