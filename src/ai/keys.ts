import type { ClientKeys } from '../../shared/types';

/**
 * API keys typed into Settings for testing. They stay on this device, in the
 * app's own private storage (not shared with other apps or sites), and go
 * only to your story server, in a header on each request. The server uses
 * them for that request and never saves or logs them.
 */
const KEY = 'city-stories.api-keys.v1';

export const KEY_FIELDS: { id: keyof ClientKeys; label: string; header: string; placeholder: string }[] = [
  { id: 'anthropic', label: 'Anthropic (Claude)', header: 'X-Anthropic-Key', placeholder: 'sk-ant-…' },
  { id: 'openai', label: 'OpenAI', header: 'X-OpenAI-Key', placeholder: 'sk-…' },
  { id: 'gemini', label: 'Google Gemini', header: 'X-Gemini-Key', placeholder: 'AIza…' },
  { id: 'elevenlabs', label: 'ElevenLabs (voice)', header: 'X-ElevenLabs-Key', placeholder: 'sk_…' },
  { id: 'google', label: 'Google Maps (Places, Routes)', header: 'X-Google-Maps-Key', placeholder: 'AIza…' },
];

let keys: ClientKeys = load();

function load(): ClientKeys {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as ClientKeys) : {};
  } catch {
    return {};
  }
}

export function getKeys(): ClientKeys {
  return { ...keys };
}

/** Saves the keys; empty fields are removed. */
export function setKeys(next: ClientKeys): void {
  keys = {};
  for (const f of KEY_FIELDS) {
    const v = next[f.id]?.trim();
    if (v) keys[f.id] = v;
  }
  try {
    if (Object.keys(keys).length) localStorage.setItem(KEY, JSON.stringify(keys));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: kept for this session only */
  }
}

/** Headers that carry the saved keys to the story server. */
export function keyHeaders(): Record<string, string> {
  const h: Record<string, string> = {};
  for (const f of KEY_FIELDS) if (keys[f.id]) h[f.header] = keys[f.id]!;
  return h;
}

/** "sk-ant-…a1b2" style hint so a saved key can be recognised without showing it. */
export function maskKey(k: string): string {
  return k.length <= 8 ? '••••' : `${k.slice(0, 4)}…${k.slice(-4)}`;
}
