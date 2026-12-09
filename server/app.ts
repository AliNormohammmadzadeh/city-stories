import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { buildPrompt } from '../shared/prompt';
import { toSentences } from '../shared/sentences';
import type { StoryEvent, StoryRequestContext, TextModelChoice, VoiceChoice } from '../shared/types';
import { isConfigured, providerList, type AiConfig } from './config';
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
 */
export function createHandler(cfg: AiConfig) {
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
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Trip-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return void res.end();
    }
    try {
      if (req.method === 'GET' && url.pathname === '/api/providers') return json(res, 200, providerList(cfg));
      if (req.method === 'POST' && url.pathname === '/api/prompt') {
        const { context } = (await body(req)) as { context: StoryRequestContext };
        return json(res, 200, buildPrompt(context));
      }
      if (req.method === 'POST' && url.pathname === '/api/story') return story(req, res, cfg);
      if (req.method === 'POST' && url.pathname === '/api/tts') return tts(req, res, cfg);
      if (req.method === 'POST' && url.pathname === '/api/realtime/session') return realtime(req, res, cfg);
      const trip = url.pathname.match(/^\/api\/trips\/([A-Za-z0-9-]{8,80})$/);
      if (req.method === 'POST' && trip) return saveTrip(req, res, trip[1]);
      json(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: (err as Error).message });
      else res.end();
    }
  };
}

async function story(req: IncomingMessage, res: ServerResponse, cfg: AiConfig): Promise<void> {
  const { context, text } = (await body(req)) as { context: StoryRequestContext; text?: TextModelChoice };
  const providerId = text?.provider ?? 'template';
  const provider = textProviders[providerId];
  if (!provider || !cfg.text[providerId]) return json(res, 400, { error: `Unknown text provider "${providerId}"` });
  if (!isConfigured(providerId)) return json(res, 400, { error: `No API key set for ${providerId}` });
  const model = text?.model || cfg.text[providerId].default;

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const send = (e: StoryEvent) => res.write(`data: ${JSON.stringify(e)}\n\n`);

  const prompt = buildPrompt(context);
  send({ type: 'meta', provider: providerId, model, prompt });
  const t0 = Date.now();
  let first: number | null = null;
  try {
    const chunks = provider.stream({ ...prompt, model, context, signal: abort.signal });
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

async function tts(req: IncomingMessage, res: ServerResponse, cfg: AiConfig): Promise<void> {
  const { text, voice } = (await body(req)) as { text: string; voice: VoiceChoice };
  const provider = ttsProviders[voice?.provider];
  if (!provider || !cfg.tts[voice.provider]) return json(res, 400, { error: `Unknown voice provider "${voice?.provider}"` });
  if (!isConfigured(voice.provider)) return json(res, 400, { error: `No API key set for ${voice.provider}` });
  if (!text?.trim()) return json(res, 400, { error: 'No text' });
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const out = await provider.synthesize({
    text,
    model: voice.model || cfg.tts[voice.provider].default,
    voice: voice.voice || cfg.tts[voice.provider].defaultVoice || '',
    instructions: voice.instructions,
    signal: abort.signal,
  });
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

async function realtime(req: IncomingMessage, res: ServerResponse, cfg: AiConfig): Promise<void> {
  const { context, provider: id, model, voice } = (await body(req)) as {
    context: StoryRequestContext;
    provider: string;
    model?: string;
    voice?: string;
  };
  const provider = realtimeProviders[id];
  const entry = cfg.realtime[id];
  if (!provider || !entry) return json(res, 400, { error: `Unknown realtime provider "${id}"` });
  if (!isConfigured(id)) return json(res, 400, { error: `No API key set for ${id}` });
  const prompt = buildPrompt(context);
  const instructions = `${prompt.system}\n\nYou are in a live voice conversation. Start by telling the story, then answer the walker's questions briefly. Keep replies under 40 words unless asked for more.\n\n${prompt.user}`;
  json(res, 200, await provider.createSession({ model: model || entry.default, voice: voice || entry.defaultVoice || '', instructions }));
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
