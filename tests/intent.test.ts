import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPrompt } from '../shared/prompt';
import { selectDetails } from '../shared/details';
import { templateSentences } from '../shared/template';
import type { WalkerIntent } from '../shared/types';
import { FusedWalkerSource } from '../src/fusion/fusedSource';
import { bearingDegrees, offset, type LatLng } from '../src/geo/math';
import { emptyState, type WalkerState } from '../src/geo/types';
import { IntentEngine } from '../src/intent/engine';
import { parseLocations } from '../src/locations/loader';
import { ProximityEngine } from '../src/proximity/engine';
import { TripRecorder } from '../src/record/recorder';
import { ReplaySensorSource } from '../src/record/replaySource';
import type { SensorSink, SensorSource } from '../src/sensors/types';
import { buildStoryContext } from '../src/story/context';
import { StoryPlayer } from '../src/story/player';
import type { StoryContext, StoryGenerator } from '../src/story/types';

const locations = parseLocations(JSON.parse(readFileSync('public/locations.json', 'utf8')));
const prox = new ProximityEngine(locations);
const style = { tone: 'warm' as const, lengthWords: 120 };
const byId = (id: string) => locations.find((l) => l.id === id)!;
const noInput = { heard: new Set<string>(), routeNextId: null, insideId: null };

function state(position: LatLng, course: number | null, speed: number, heading: number | null = course): WalkerState {
  return { ...emptyState(), position, course, heading, speed, accuracy: 5 };
}

/** Walks from `from` in a straight line along `course` for `seconds`, feeding the engine at 20 Hz. */
function walk(engine: IntentEngine, from: LatLng, course: number, seconds: number, t0: number, speed = 1.3) {
  let p = from;
  let t = t0;
  for (let i = 0; i < seconds * 20; i++) {
    p = offset(p, speed * 0.05, course);
    t += 50;
    engine.update(state(p, course, speed), prox.nearby(p), noInput, t);
  }
  return { p, t };
}

describe('sight details', () => {
  it('loads rich details for every stop', () => {
    for (const l of locations) {
      expect(l.details?.summary, l.id).toBeTruthy();
      expect(l.details?.timeline?.length, l.id).toBeGreaterThan(0);
      expect(l.details?.lookFor?.length, l.id).toBeGreaterThan(0);
    }
  });

  it('picks fewer sections for a brief story and puts the walker focus first', () => {
    const d = byId('kaiserdom').details;
    const brief = selectDetails(d, 'brief');
    const deep = selectDetails(d, 'deep', ['architecture']);
    expect(brief.sections.length).toBeLessThanOrEqual(2);
    expect(brief.sections.every((s) => s.items.length <= 2)).toBe(true);
    expect(deep.sections[0].section).toBe('architecture');
    expect(deep.sections.length).toBeGreaterThan(brief.sections.length);
  });
});

describe('intent engine', () => {
  it('works out where you are heading, and switches within seconds after a turn', () => {
    const engine = new IntentEngine();
    const dom = byId('kaiserdom');
    const markt = byId('kleinmarkthalle');
    // Start between the cathedral and the market hall, walk towards the cathedral.
    const start = offset(dom, 160, bearingDegrees(dom, markt));
    let r = walk(engine, start, bearingDegrees(start, dom), 10, 0);
    expect(engine.candidates[0].id).toBe('kaiserdom');
    expect(engine.intent.mode).toBe('heading-to');
    expect(engine.intent.likelyDestination?.name).toBe(dom.name);

    // Turn around towards the market hall: within 5 s it should be the favourite.
    r = walk(engine, r.p, bearingDegrees(r.p, markt), 5, r.t);
    expect(engine.candidates[0].id).toBe('kleinmarkthalle');
  });

  it('offers a place for early story generation once it is likely and close', () => {
    const engine = new IntentEngine();
    const dom = byId('kaiserdom');
    const start = offset(dom, 110, 90);
    walk(engine, start, bearingDegrees(start, dom), 8, 0);
    const c = engine.prefetchCandidate();
    expect(c?.id).toBe('kaiserdom');
    expect(c!.etaSeconds).toBeLessThan(60);
  });

  it('wants brief stories when hurrying and deep ones when lingering and looking', () => {
    const fast = new IntentEngine();
    const dom = byId('kaiserdom');
    walk(fast, offset(dom, 400, 0), 270, 10, 0, 2.2);
    expect(fast.intent.mode).toBe('hurrying');
    expect(fast.intent.depth).toBe('brief');
    expect(fast.intent.focus).toContain('highlights');

    const slow = new IntentEngine();
    const p = offset(dom, 20, 180); // facing north to the cathedral
    for (let t = 0; t < 8000; t += 50) {
      slow.update(state(p, null, 0.05, 0), prox.nearby(p), { ...noInput, insideId: 'kaiserdom' }, t);
    }
    expect(slow.intent.mode).toBe('lingering');
    expect(slow.intent.lookingAt).toBe(dom.name);
    expect(slow.intent.depth).toBe('deep');
    expect(slow.intent.focus[0]).toBe('lookFor');
  });

  it('shortens stories after skips', () => {
    const e = new IntentEngine();
    const p = offset(byId('roemerberg'), 300, 0);
    walk(e, p, 0, 3, 0);
    const before = e.intent.depth;
    e.noteSkip();
    e.noteSkip();
    walk(e, p, 0, 1, 3000);
    expect(before).toBe('standard');
    expect(e.intent.depth).toBe('brief');
  });
});

describe('intent in the prompt', () => {
  const dom = byId('kaiserdom');
  const position = offset(dom, 20, 180);
  const nearby = prox.nearby(position);
  const make = (walkerIntent: WalkerIntent, intent: StoryContext['intent'] = 'arrival', directionNeutral = false) =>
    buildStoryContext({
      target: nearby.find((n) => n.location.id === 'kaiserdom')!,
      intent,
      walker: state(position, 0, 0.1),
      nearby,
      locations,
      heardIds: [],
      style,
      walkerIntent,
      directionNeutral,
    });
  const hurrying: WalkerIntent = { mode: 'hurrying', summary: 'Walking fast at 7.9 km/h.', depth: 'brief', focus: ['highlights'], interests: [] };
  const lingering: WalkerIntent = {
    mode: 'lingering',
    summary: 'Taking their time at the cathedral, looking at it.',
    lookingAt: dom.name,
    depth: 'deep',
    focus: ['lookFor', 'architecture', 'stories'],
    interests: ['church'],
  };

  it('injects what the walker wants and sizes the story to it', () => {
    const fast = buildPrompt(make(hurrying)).user;
    expect(fast).toContain('What the walker seems to want');
    expect(fast).toContain('keep it short');
    expect(fast).toContain('about 60 words');

    const slow = buildPrompt(make(lingering)).user;
    expect(slow).toContain('looking right at it');
    expect(slow).toContain('about 190 words');
    expect(slow).toContain('Things the walker can spot from here:');
    expect(slow).toContain('They have spent most time at: church');
    expect(slow.length).toBeGreaterThan(fast.length);
  });

  it('writes stories generated ahead of time without left/right', () => {
    const u = buildPrompt(make(hurrying, 'arrival', true)).user;
    expect(u).toContain('Do not say where the place is relative to the walker');
    expect(u).not.toMatch(/on their (left|right)|straight ahead of them/);
    expect(templateSentences(make(hurrying, 'arrival', true))[0]).not.toMatch(/Look to your|in front of you/);
  });

  it('has short tasks for wrap-up and a deeper one for deep dives', () => {
    expect(buildPrompt(make(lingering, 'wrap-up')).user).toContain('one short, friendly sentence');
    const deep = buildPrompt(make(lingering, 'deep-dive')).user;
    expect(deep).toContain('Go deeper');
    expect(deep).toContain('do not repeat them');
    expect(templateSentences(make(lingering, 'deep-dive')).length).toBeGreaterThan(1);
  });
});

/** Generator that yields numbered sentences slowly, counting calls. */
class SlowGenerator implements StoryGenerator {
  id = 'slow-test';
  calls: StoryContext[] = [];
  async *generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string> {
    this.calls.push(ctx);
    const n = ctx.intent === 'arrival' || ctx.intent === 'deep-dive' ? 6 : 1;
    for (let i = 0; i < n; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (signal.aborted) return;
      yield `${ctx.intent} ${ctx.place.id} ${i}.`;
    }
  }
}

function makePlayer(gen: SlowGenerator, sayMs = 5) {
  const spoken: string[] = [];
  const ended: { id: string; completed: boolean }[] = [];
  const position = offset(byId('kaiserdom'), 10, 180);
  const nearby = prox.nearby(position);
  const player = new StoryPlayer(
    gen,
    {
      id: 'test-voice',
      unlock() {},
      stop() {},
      async say(text: string, signal?: AbortSignal) {
        await new Promise((r) => setTimeout(r, sayMs));
        if (signal?.aborted) return false;
        spoken.push(text);
        return true;
      },
    },
    (target, intent, heardIds, opts) =>
      buildStoryContext({ target, intent, walker: state(position, 0, 1), nearby, locations, heardIds, style, directionNeutral: opts?.directionNeutral }),
    () => true,
    { onStart() {}, onProgress() {}, onStatus() {}, onEnd: (l, completed) => ended.push({ id: l.id, completed }) },
  );
  return { player, spoken, ended, target: nearby.find((n) => n.location.id === 'kaiserdom')!, nearby };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
};

describe('story player adapts', () => {
  it('uses a story generated on the way, led by a where-to-look line', async () => {
    const gen = new SlowGenerator();
    const { player, spoken, ended, target } = makePlayer(gen);
    expect(player.prefetch(target)).toBe(true);
    expect(gen.calls[0].directionNeutral).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    player.enqueue(target);
    await until(() => ended.length === 1);
    expect(gen.calls).toHaveLength(1); // not generated twice
    expect(spoken[0]).toMatch(/in front of you|Look to your|Turn around|You are now at/);
    expect(spoken.slice(1)).toEqual([0, 1, 2, 3, 4, 5].map((i) => `arrival kaiserdom ${i}.`));
  });

  it('wraps up after the current sentence when the walker leaves', async () => {
    const gen = new SlowGenerator();
    const { player, spoken, ended, target, nearby } = makePlayer(gen, 20);
    player.enqueue(target);
    await until(() => spoken.length === 2);
    const closing = buildStoryContext({ target, intent: 'wrap-up', walker: state(target.location, 0, 1), nearby, locations, heardIds: [], style });
    expect(player.wrapUp(closing)).toBe(true);
    await until(() => ended.length === 1);
    expect(ended[0].completed).toBe(false);
    expect(spoken.length).toBeLessThanOrEqual(4);
    expect(spoken[spoken.length - 1]).toBe('wrap-up kaiserdom 0.');
  });

  it('wraps up a prefetched story too, even with asides arriving', async () => {
    const gen = new SlowGenerator();
    const { player, spoken, ended, target, nearby } = makePlayer(gen, 20);
    player.prefetch(target);
    await new Promise((r) => setTimeout(r, 60));
    player.enqueue(target);
    await until(() => spoken.length === 2);
    const ctx = (intent: 'wrap-up' | 'motion') =>
      buildStoryContext({ target, intent, walker: state(target.location, 0, 1), nearby, locations, heardIds: [], style, motion: { kind: 'turned', description: 'turned left' } });
    expect(player.wrapUp(ctx('wrap-up'))).toBe(true);
    player.interject(ctx('motion'));
    await until(() => ended.length === 1);
    expect(spoken.length).toBeLessThanOrEqual(5);
  });

  it('moves on instead of getting stuck when the voice fails', async () => {
    const gen = new SlowGenerator();
    const ended: boolean[] = [];
    const position = offset(byId('kaiserdom'), 10, 180);
    const nearby = prox.nearby(position);
    const player = new StoryPlayer(
      gen,
      { id: 'broken', unlock() {}, stop() {}, say: async () => false },
      (target, intent, heardIds) => buildStoryContext({ target, intent, walker: state(position, 0, 1), nearby, locations, heardIds, style }),
      () => true,
      { onStart() {}, onProgress() {}, onStatus() {}, onEnd: (_l, completed) => ended.push(completed) },
    );
    player.enqueue(nearby.find((n) => n.location.id === 'kaiserdom')!);
    await until(() => ended.length === 1);
    expect(ended[0]).toBe(true);
  });

  it('plays a deep dive for the same place after its story', async () => {
    const gen = new SlowGenerator();
    const { player, spoken, ended, target } = makePlayer(gen, 1);
    player.enqueue(target);
    await until(() => ended.length === 1);
    player.enqueue(target, 'deep-dive');
    await until(() => ended.length === 2);
    expect(spoken.filter((s) => s.startsWith('deep-dive'))).toHaveLength(6);
  });
});

describe('trip recorder and replay', () => {
  afterEach(() => vi.useRealTimers());

  class FakeSensors implements SensorSource {
    sink!: SensorSink;
    async start(sink: SensorSink) {
      this.sink = sink;
      return { platform: 'android' as const, fusedProvider: 'test', gyroscope: true, compass: true, stepEvents: true, dualFrequencyCapable: true };
    }
    stop() {}
  }

  it('records raw sensors and replays them through the same filter', async () => {
    const rec = new TripRecorder(0);
    const fake = new FakeSensors();
    const live = new FusedWalkerSource(rec.tap(fake));
    const liveStates: WalkerState[] = [];
    await live.start((s) => liveStates.push(s), { autoTick: false });
    let p: LatLng = { lat: 50.1106, lng: 8.6818 };
    for (let t = 0; t <= 20_000; t += 50) {
      p = offset(p, 1.3 * 0.05, 90);
      if (t % 100 === 0) fake.sink.motion([{ t, yawRate: 0, accV: Math.sin(t / 80) }]);
      if (t % 500 === 0) fake.sink.step(t);
      if (t % 200 === 0) fake.sink.heading({ heading: 90, accuracy: 10, t });
      if (t % 1000 === 0) fake.sink.fix({ ...p, accuracy: 6, speed: 1.3, speedAccuracy: 0.3, course: 90, courseAccuracy: 10, t, source: 'android-fused' });
      live.tick(t);
    }
    rec.app('arrival', { place: 'x' }, 1000);
    const log = JSON.parse(rec.toJSON());
    expect(log.capabilities.dualFrequencyCapable).toBe(true);
    const kinds = new Set(log.events.map((e: { k: string }) => e.k));
    for (const k of ['fix', 'heading', 'motion', 'step', 'app']) expect(kinds.has(k)).toBe(true);

    vi.useFakeTimers();
    const replay = new ReplaySensorSource(log, 4, () => Date.now());
    let ended = false;
    replay.onEnd = () => (ended = true);
    const again = new FusedWalkerSource(replay);
    const replayed: WalkerState[] = [];
    await again.start((s) => replayed.push(s), { autoTick: false });
    for (let i = 0; i < 120 && !ended; i++) {
      vi.advanceTimersByTime(50);
      again.tick(Date.now());
    }
    expect(ended).toBe(true);
    const lastLive = liveStates[liveStates.length - 1].position!;
    const lastReplay = replayed[replayed.length - 1].position!;
    expect(Math.abs(lastLive.lng - lastReplay.lng)).toBeLessThan(0.0003); // within ~20 m
  });
});
