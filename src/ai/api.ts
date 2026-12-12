import type { OrchestratorInfo, ProviderInfo, RoleModels, StoryEvent, StoryRequestContext, TextModelChoice, VoiceChoice } from '../../shared/types';
import { keyHeaders } from './keys';

/** Browser client for the City Stories API server (keys live there, never here). */
const SERVER_KEY = 'cityStories.server';
let BASE = loadServer();

function loadServer(): string {
  try {
    const saved = localStorage.getItem(SERVER_KEY);
    if (saved !== null) return saved;
  } catch {
    /* no storage */
  }
  return (import.meta.env.VITE_API_BASE as string | undefined) ?? '';
}

/** Story server address: set in the app (saved on the phone), else VITE_API_BASE, else same origin. */
export function getServer(): string {
  return BASE;
}

export function setServer(url: string): void {
  BASE = url.trim().replace(/\/+$/, '');
  try {
    localStorage.setItem(SERVER_KEY, BASE);
  } catch {
    /* no storage */
  }
}

export async function fetchProviders(signal?: AbortSignal): Promise<ProviderInfo[]> {
  const res = await fetch(`${BASE}/api/providers`, { signal, headers: keyHeaders() });
  if (!res.ok) throw new Error(`API not reachable (${res.status})`);
  return res.json();
}

/** Which model does which part, and the models each part can switch to. */
export async function fetchOrchestrator(signal?: AbortSignal): Promise<OrchestratorInfo> {
  const res = await fetch(`${BASE}/api/orchestrator`, { signal, headers: keyHeaders() });
  if (!res.ok) throw new Error(`Orchestrator not reachable (${res.status})`);
  return res.json();
}

export async function fetchPrompt(context: StoryRequestContext): Promise<{ system: string; user: string }> {
  const res = await fetch(`${BASE}/api/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ context }) });
  return res.json();
}

/** Streams story events (one per sentence) from the server. */
export async function* streamStory(
  context: StoryRequestContext,
  text: TextModelChoice,
  signal: AbortSignal,
  models: RoleModels = {},
): AsyncIterable<StoryEvent> {
  const res = await fetch(`${BASE}/api/story`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...keyHeaders() },
    body: JSON.stringify({ context, text, models }),
    signal,
  });
  if (!res.ok || !res.body) {
    const msg = await res.text().catch(() => '');
    throw new Error(parseError(msg) ?? `Story request failed (${res.status})`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = frame.split('\n').find((l) => l.startsWith('data: '));
      if (line) yield JSON.parse(line.slice(6)) as StoryEvent;
    }
  }
}

export async function fetchSpeech(text: string, voice: VoiceChoice, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(`${BASE}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...keyHeaders() },
    body: JSON.stringify({ text, voice }),
    signal,
  });
  if (!res.ok) throw new Error(parseError(await res.text()) ?? `Voice request failed (${res.status})`);
  return res.blob();
}

export interface RealtimeSessionInfo {
  provider: string;
  model: string;
  clientSecret: string;
  transport: 'webrtc';
  sdpUrl: string;
}

export async function createRealtimeSession(
  context: StoryRequestContext,
  provider: string,
  model?: string,
  voice?: string,
): Promise<RealtimeSessionInfo> {
  const res = await fetch(`${BASE}/api/realtime/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...keyHeaders() },
    body: JSON.stringify({ context, provider, model, voice }),
  });
  if (!res.ok) throw new Error(parseError(await res.text()) ?? `Realtime session failed (${res.status})`);
  return res.json();
}

function parseError(text: string): string | null {
  try {
    return JSON.parse(text).error ?? null;
  } catch {
    return null;
  }
}

/** Uploads a field-test trip log to the story server (saved under trips/ there). */
export async function uploadTrip(id: string, json: string, signal?: AbortSignal): Promise<void> {
  const token = import.meta.env.VITE_TRIP_UPLOAD_TOKEN as string | undefined;
  const res = await fetch(`${BASE}/api/trips/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Trip-Token': token } : {}) },
    body: json,
    signal,
  });
  if (!res.ok) throw new Error(`Trip upload failed (${res.status})`);
}
