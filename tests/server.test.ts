import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHandler } from '../server/app';
import { loadConfig } from '../server/config';
import { pcmToWav } from '../server/providers/tts';
import type { StoryEvent, StoryRequestContext } from '../shared/types';

let server: Server;
let base = '';
const saved = { ...process.env };

beforeAll(async () => {
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'ELEVENLABS_API_KEY']) delete process.env[k];
  server = createServer(createHandler(loadConfig()));
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  process.env = saved;
});

const context: StoryRequestContext = {
  intent: 'arrival',
  city: 'Frankfurt am Main',
  place: { id: 'roemerberg', name: 'Römer and Römerberg', facts: ['The Römer has been the city hall for about six centuries.'] },
  distanceMeters: 20,
  direction: 'right',
  facingCompass: 'north',
  walkingCompass: 'north',
  speedKmh: 4.5,
  nearby: [{ name: 'Old St. Nicholas Church', distanceMeters: 80, direction: 'ahead', heard: false }],
  heardNames: ['Kleinmarkthalle'],
  nextStopName: 'Old St. Nicholas Church',
  localTime: '15:30',
  style: { tone: 'warm', lengthWords: 100 },
};

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('API server', () => {
  it('lists providers and marks those without keys', async () => {
    const list = (await (await fetch(base + '/api/providers')).json()) as { id: string; kind: string; configured: boolean }[];
    expect(list.find((p) => p.id === 'template')?.configured).toBe(true);
    expect(list.find((p) => p.id === 'anthropic' && p.kind === 'text')?.configured).toBe(false);
    expect(list.some((p) => p.kind === 'realtime' && p.id === 'openai')).toBe(true);
  });

  it('streams a story sentence by sentence with the prompt it used', async () => {
    const res = await post('/api/story', { context, text: { provider: 'template', model: 'facts' } });
    expect(res.headers.get('content-type')).toMatch(/event-stream/);
    const events = (await res.text())
      .split('\n\n')
      .filter((f) => f.startsWith('data: '))
      .map((f) => JSON.parse(f.slice(6)) as StoryEvent);
    expect(events[0]).toMatchObject({ type: 'meta', provider: 'template' });
    const sentences = events.filter((e) => e.type === 'sentence').map((e) => (e as { text: string }).text);
    expect(sentences[0]).toBe('Look to your right. That is Römer and Römerberg.');
    expect(sentences).toContain('The Römer has been the city hall for about six centuries.');
    expect(events.at(-1)).toMatchObject({ type: 'done' });
  });

  it('refuses a provider that has no API key, with a clear message', async () => {
    const res = await post('/api/story', { context, text: { provider: 'anthropic', model: 'claude-opus-5-5' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No API key set for anthropic/);
    const tts = await post('/api/tts', { text: 'Hello', voice: { provider: 'elevenlabs', voice: 'x' } });
    expect(tts.status).toBe(400);
  });

  it('returns the exact prompt for the playground', async () => {
    const p = await (await post('/api/prompt', { context })).json();
    expect(p.user).toMatch(/Old St\. Nicholas Church: 80 m, straight ahead of them/);
  });

  it('wraps raw PCM as a playable WAV', () => {
    const wav = pcmToWav(new Uint8Array(480), 24000);
    expect(Buffer.from(wav.slice(0, 4)).toString()).toBe('RIFF');
    expect(wav.length).toBe(524);
  });
});

describe('trip upload', () => {
  it('saves a field-test trip log and rejects anything else', async () => {
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(`${tmpdir()}/trips-`);
    process.env.TRIPS_DIR = dir;
    const ok = await post('/api/trips/2026-12-09-test01', { version: 1, events: [{ t: 0, k: 'step' }] });
    expect(ok.status).toBe(200);
    expect(JSON.parse(readFileSync(`${dir}/2026-12-09-test01.json`, 'utf8')).events).toHaveLength(1);
    expect((await post('/api/trips/2026-12-09-test02', { hello: 1 })).status).toBe(400);
    expect((await post('/api/trips/../../etc', { version: 1, events: [] })).status).toBe(404);
  });
});
