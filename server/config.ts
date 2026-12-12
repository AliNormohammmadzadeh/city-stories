import { readFileSync } from 'node:fs';
import type { ClientKeys, ProviderInfo } from '../shared/types';

interface Entry {
  label: string;
  models: string[];
  default: string;
  voices?: string[];
  defaultVoice?: string;
}
export interface AiConfig {
  text: Record<string, Entry>;
  tts: Record<string, Entry>;
  realtime: Record<string, Entry>;
  /** Model routing, prices and places settings for the orchestrator (server/orchestrator/config.ts). */
  orchestrator?: Record<string, unknown>;
}

export function loadConfig(path = 'ai.config.json'): AiConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return { text: raw.text ?? {}, tts: raw.tts ?? {}, realtime: raw.realtime ?? {}, orchestrator: raw.orchestrator };
}

/** Which env var each provider needs. Providers without a key show as not configured. */
export const KEY_ENV: Record<string, string | null> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  elevenlabs: 'ELEVENLABS_API_KEY',
  template: null,
  // Always available: uses Claude when ANTHROPIC_API_KEY is set, the offline template otherwise.
  orchestrator: null,
  browser: null,
};

/** Key a provider should use for this request: one typed into the app, else the server's .env. */
export function keyFor(provider: string, keys: ClientKeys = {}, env = process.env): string | undefined {
  const fromApp = keys[provider as keyof ClientKeys];
  if (fromApp) return fromApp;
  const k = KEY_ENV[provider];
  return k ? env[k] || undefined : undefined;
}

export function isConfigured(provider: string, env = process.env, keys: ClientKeys = {}): boolean {
  const k = KEY_ENV[provider];
  return k === null || (k !== undefined && !!keyFor(provider, keys, env));
}

export function providerList(cfg: AiConfig, env = process.env, keys: ClientKeys = {}): ProviderInfo[] {
  const out: ProviderInfo[] = [];
  for (const kind of ['text', 'tts', 'realtime'] as const) {
    for (const [id, e] of Object.entries(cfg[kind])) {
      out.push({
        id,
        label: e.label,
        kind,
        configured: isConfigured(id, env, keys),
        models: e.models,
        voices: e.voices,
        defaultModel: e.default,
        defaultVoice: e.defaultVoice,
      });
    }
  }
  return out;
}
