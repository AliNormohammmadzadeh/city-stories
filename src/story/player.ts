import type { StoryIntent } from '../../shared/types';
import { orientationLine } from '../../shared/template';
import type { MarkedLocation } from '../locations/types';
import type { NearbyLocation } from '../proximity/engine';
import type { SpeechOutput } from '../speech/types';
import type { StoryContext, StoryGenerator } from './types';

export type ContextFactory = (
  target: NearbyLocation,
  intent: StoryIntent,
  heardIds: readonly string[],
  opts?: { directionNeutral?: boolean },
) => StoryContext;

/** A story generated before arrival: sentences keep arriving in the background, readers wait for more. */
class BufferedStory {
  sentences: string[] = [];
  done = false;
  readonly createdAt = Date.now();
  readonly abort = new AbortController();
  private waiters: (() => void)[] = [];

  constructor(source: (signal: AbortSignal) => AsyncIterable<string>) {
    void (async () => {
      try {
        for await (const s of source(this.abort.signal)) {
          if (this.abort.signal.aborted) break;
          this.sentences.push(s);
          this.flush();
        }
      } catch (err) {
        console.warn('Prefetch failed', err);
      } finally {
        this.done = true;
        this.flush();
      }
    })();
  }

  private flush(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async *read(signal: AbortSignal): AsyncGenerator<string> {
    let i = 0;
    while (!signal.aborted) {
      if (i < this.sentences.length) yield this.sentences[i++];
      else if (this.done) return;
      else await new Promise<void>((r) => this.waiters.push(r));
    }
  }
}

const PREFETCH_MAX_AGE_MS = 5 * 60_000;

interface QueueItem {
  n: NearbyLocation;
  intent: StoryIntent;
}

export type PlayerStatus = 'idle' | 'generating' | 'speaking' | 'paused';

export interface PlayerEvents {
  onStart(location: MarkedLocation): void;
  /** Full list of sentences so far, and which one is being spoken. */
  onProgress(sentences: string[], speakingIndex: number): void;
  onStatus(status: PlayerStatus): void;
  onEnd(location: MarkedLocation, completed: boolean): void;
  /** A short spoken aside (e.g. reacting to a turn) is being said. */
  onAside?(text: string): void;
  /** A story was generated ahead of arrival and is ready (or still streaming). */
  onPrefetch?(location: MarkedLocation): void;
}

/**
 * Plays one story at a time, sentence by sentence. Generation and speech run
 * in parallel: sentences are spoken as soon as they arrive. Supports pause,
 * resume (repeats the interrupted sentence), skip and replay. Places reached
 * while a story is playing are queued.
 */
export class StoryPlayer {
  private queue: QueueItem[] = [];
  private prefetched = new Map<string, BufferedStory>();
  private visited: string[] = [];
  private session: {
    location: MarkedLocation;
    intent: StoryIntent;
    /** Stops generation only (wrap-up), while speech finishes the current sentence. */
    producer: AbortController;
    sentences: string[];
    index: number;
    done: boolean;
    abort: AbortController;
    wake: () => void;
  } | null = null;
  private paused = false;
  private lastPlayed: QueueItem | null = null;
  private asides: StoryContext[] = [];
  private asideAbort: AbortController | null = null;

  constructor(
    private generator: StoryGenerator,
    private narrator: SpeechOutput,
    private makeContext: ContextFactory,
    private stillNear: (id: string) => boolean,
    private events: PlayerEvents,
  ) {}

  get busy(): boolean {
    return this.session !== null;
  }

  get visitedIds(): readonly string[] {
    return this.visited;
  }

  setGenerator(g: StoryGenerator): void {
    this.generator = g;
  }

  setNarrator(n: SpeechOutput): void {
    this.narrator.stop();
    this.narrator = n;
  }

  /** Id of the place whose story is playing, if any. */
  get currentId(): string | null {
    return this.session?.location.id ?? null;
  }

  /** Intent of the story playing now, if any. */
  get currentIntent(): StoryIntent | null {
    return this.session?.intent ?? null;
  }

  enqueue(n: NearbyLocation, intent: StoryIntent = 'arrival'): void {
    if (this.session?.location.id === n.location.id && this.session.intent === intent) return;
    if (this.queue.some((q) => q.n.location.id === n.location.id && q.intent === intent)) return;
    this.queue.push({ n, intent });
    // Arriving somewhere beats a short aside.
    this.asideAbort?.abort();
    if (!this.session) void this.playNext();
  }

  /**
   * Say a short aside (e.g. a reaction to a turn). During a story it is
   * spoken after the current sentence, then the story continues. Only the
   * latest aside is kept: an old reaction is useless once you've moved on.
   */
  interject(ctx: StoryContext): void {
    this.asides = [ctx];
    if (this.session) return; // picked up by the story loop
    if (this.asideAbort) return; // one is already playing; the newest waits
    void this.playAsidesWhileIdle();
  }

  private async playAsidesWhileIdle(): Promise<void> {
    const abort = new AbortController();
    this.asideAbort = abort;
    try {
      while (this.asides.length && !abort.signal.aborted && !this.session) await this.speakAside(abort.signal);
    } finally {
      if (this.asideAbort === abort) this.asideAbort = null;
    }
  }

  private async speakAside(signal: AbortSignal): Promise<void> {
    const ctx = this.asides.shift();
    if (!ctx) return;
    for await (const text of this.generator.generate(ctx, signal)) {
      if (signal.aborted) return;
      this.events.onAside?.(text);
      await this.narrator.say(text, signal);
    }
  }

  /**
   * Start generating a place's arrival story now, while the walker is still
   * on the way, so it plays without delay on arrival. The story is written
   * without "on your left" (we don't know yet); a one-line orientation is
   * spoken first on arrival instead.
   */
  prefetch(n: NearbyLocation): boolean {
    const id = n.location.id;
    if (this.prefetched.has(id) || this.visited.includes(id) || this.session?.location.id === id) return false;
    // Keep at most two in flight: the walker can only be heading one way.
    if (this.prefetched.size >= 2) {
      const oldest = [...this.prefetched.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      oldest[1].abort.abort();
      this.prefetched.delete(oldest[0]);
    }
    const ctx = this.makeContext(n, 'arrival', this.visited, { directionNeutral: true });
    const story = new BufferedStory((signal) => this.generator.generate(ctx, signal));
    this.prefetched.set(id, story);
    this.events.onPrefetch?.(n.location);
    return true;
  }

  hasPrefetched(id: string): boolean {
    return this.prefetched.has(id);
  }

  /** Drop a prefetched story (e.g. the walker turned away from that place). */
  dropPrefetch(id: string): void {
    this.prefetched.get(id)?.abort.abort();
    this.prefetched.delete(id);
  }

  /**
   * The walker is leaving mid-story: finish the sentence being spoken, stop
   * generating, and close with a short line instead of talking about a place
   * that is now behind them.
   */
  wrapUp(closing: StoryContext, opts: { urgent?: boolean } = {}): boolean {
    const s = this.session;
    if (!s) return false;
    // Urgent (the walker already reached the next place): cut the current sentence short too.
    if (opts.urgent) this.narrator.stop();
    if (s.intent === 'wrap-up' || (s.done && s.index >= s.sentences.length - 1)) return opts.urgent === true;
    s.producer.abort();
    s.sentences.length = Math.min(s.sentences.length, s.index + 1);
    s.done = true;
    this.events.onProgress(s.sentences, s.index);
    this.asides = [closing];
    s.wake();
    return true;
  }

  pause(): void {
    if (!this.session || this.paused) return;
    this.paused = true;
    this.narrator.stop();
    this.events.onStatus('paused');
  }

  resume(): void {
    if (!this.session || !this.paused) return;
    this.paused = false;
    this.session.wake();
  }

  /** Ends the current story; the next queued place (if any) plays. */
  skip(): void {
    if (!this.session) return;
    this.session.abort.abort();
    this.narrator.stop();
    this.paused = false;
    this.session.wake();
  }

  /** Plays the last story again. */
  replay(): void {
    const last = this.lastPlayed;
    if (!last) return;
    this.visited = this.visited.filter((id) => id !== last.n.location.id);
    this.skip();
    this.queue.unshift(last);
    if (!this.session) void this.playNext(true);
  }

  stopAll(): void {
    this.queue = [];
    this.skip();
  }

  private async playNext(force = false): Promise<void> {
    const item = this.queue.shift();
    if (!item) return;
    const { n, intent } = item;
    if (!force && !this.stillNear(n.location.id)) return this.playNext();

    let wake = () => {};
    const s = {
      location: n.location,
      intent,
      producer: new AbortController(),
      sentences: [] as string[],
      index: 0,
      done: false,
      abort: new AbortController(),
      wake: () => wake(),
    };
    this.session = s;
    if (intent === 'arrival') this.lastPlayed = item;
    const ctx = this.makeContext(n, intent, this.visited.filter((id) => id !== n.location.id));
    if (!this.visited.includes(n.location.id)) this.visited.push(n.location.id);
    this.events.onStart(n.location);
    this.events.onStatus('generating');

    // Use the story generated on the way here, if it's fresh, led by where to look.
    const pre = intent === 'arrival' && !force ? this.prefetched.get(n.location.id) : undefined;
    this.prefetched.delete(n.location.id);
    const usePre = pre && Date.now() - pre.createdAt < PREFETCH_MAX_AGE_MS && !pre.abort.signal.aborted;
    if (pre && !usePre) pre.abort.abort();
    const producerSignal = AbortSignal.any([s.abort.signal, s.producer.signal]);
    const source: AsyncIterable<string> = usePre
      ? (async function* () {
          yield orientationLine(n.location.name, ctx.direction);
          yield* pre.read(producerSignal);
        })()
      : this.generator.generate(ctx, producerSignal);

    // Producer: pull sentences from the generator.
    void (async () => {
      try {
        for await (const piece of source) {
          if (producerSignal.aborted) break;
          s.sentences.push(piece);
          this.events.onProgress(s.sentences, s.index);
          s.wake();
        }
      } catch (err) {
        console.error('Story generation failed', err);
      } finally {
        s.done = true;
        s.wake();
      }
    })();

    let failures = 0;
    // Consumer: speak sentences in order.
    const waitForChange = () => new Promise<void>((r) => (wake = r));
    while (!s.abort.signal.aborted) {
      if (this.paused) {
        await waitForChange();
        continue;
      }
      if (this.asides.length) {
        await this.speakAside(s.abort.signal);
        continue;
      }
      if (s.index >= s.sentences.length) {
        if (s.done) break;
        this.events.onStatus('generating');
        await waitForChange();
        continue;
      }
      this.events.onStatus('speaking');
      this.events.onProgress(s.sentences, s.index);
      // Fetch the next sentence's audio while this one plays.
      const upcoming = s.sentences[s.index + 1];
      if (upcoming) this.narrator.prepare?.(upcoming);
      const spoken = await this.narrator.say(s.sentences[s.index], s.abort.signal);
      // Paused: say the interrupted sentence again on resume. A failed sentence is
      // skipped rather than retried forever.
      if (!this.paused) {
        if (!spoken && !s.abort.signal.aborted) failures++;
        if (spoken || failures > 0) s.index++;
      }
    }

    const completed = !s.abort.signal.aborted && !s.producer.signal.aborted;
    this.session = null;
    this.events.onStatus('idle');
    this.events.onEnd(n.location, completed);
    await this.playNext();
  }
}
