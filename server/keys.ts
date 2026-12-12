import type { IncomingMessage } from 'node:http';
import type { ClientKeys } from '../shared/types';

/**
 * API keys typed into the app's Settings for testing. They travel with each
 * request in these headers, are used for that request only and are never
 * stored or logged on the server. Set ALLOW_CLIENT_KEYS=false to ignore them
 * and use only the server's own .env keys.
 */
export const KEY_HEADERS: Record<keyof ClientKeys, string> = {
  anthropic: 'x-anthropic-key',
  openai: 'x-openai-key',
  gemini: 'x-gemini-key',
  elevenlabs: 'x-elevenlabs-key',
  google: 'x-google-maps-key',
};

export function requestKeys(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): ClientKeys {
  if (env.ALLOW_CLIENT_KEYS === 'false') return {};
  const out: ClientKeys = {};
  for (const [name, header] of Object.entries(KEY_HEADERS) as [keyof ClientKeys, string][]) {
    const v = req.headers[header];
    const key = (Array.isArray(v) ? v[0] : v)?.trim();
    if (key && key.length <= 300 && /^[\x21-\x7e]+$/.test(key)) out[name] = key;
  }
  return out;
}
