import type { StoryIntent } from '../../shared/types';
import type { MarkedLocation } from '../locations/types';
import type { NearbyLocation } from '../proximity/engine';
import type { SpeechOutput } from '../speech/types';
import type { StoryContext, StoryGenerator } from './types';

export type ContextFactory = (target: NearbyLocation, intent: StoryIntent, heardIds: readonly string[]) => StoryContext;

export type PlayerStatus = 'idle' | 'generating' | 'speaking' | 'paused';

export interface PlayerEvents {
  onStart(location: MarkedLocation): void;
  /** Full list of sentences so far, and which one is being spoken. */
  onProgress(sentences: string[], speakingIndex: number): void;
  onStatus(status: PlayerStatus): void;
  onEnd(location: MarkedLocation, completed: boolean): void;
  /** A short spoken aside (e.g. reacting to a turn) is being said. */
  onAside?(text: string): void;
}

/**
 * Plays one story at a time, sentence by sentence. Generation and speech run
 * in parallel: sentences are spoken as soon as they arrive. Supports pause,
 * resume (repeats the interrupted sentence), skip and replay. Places reached
 * while a story is playing are queued.
 */
export class StoryPlayer {
  private queue: NearbyLocation[] = [];
  private visited: string[] = [];
  private session: {
    location: MarkedLocation;
    sentences: string[];
    index: number;
    done: boolean;
    abort: AbortController;
    wake: () => void;
  } | null = null;
  private paused = false;
  private lastPlayed: NearbyLocation | null = null;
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

  enqueue(n: NearbyLocation): void {
    if (this.session?.location.id === n.location.id) return;
    if (this.queue.some((q) => q.location.id === n.location.id)) return;
    this.queue.push(n);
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
    this.visited = this.visited.filter((id) => id !== last.location.id);
    this.skip();
    this.queue.unshift(last);
    if (!this.session) void this.playNext(true);
  }

  stopAll(): void {
    this.queue = [];
    this.skip();
  }

  private async playNext(force = false): Promise<void> {
    const n = this.queue.shift();
    if (!n) return;
    if (!force && !this.stillNear(n.location.id)) return this.playNext();

    let wake = () => {};
    const s = {
      location: n.location,
      sentences: [] as string[],
      index: 0,
      done: false,
      abort: new AbortController(),
      wake: () => wake(),
    };
    this.session = s;
    this.lastPlayed = n;
    const ctx = this.makeContext(n, 'arrival', this.visited.filter((id) => id !== n.location.id));
    if (!this.visited.includes(n.location.id)) this.visited.push(n.location.id);
    this.events.onStart(n.location);
    this.events.onStatus('generating');

    // Producer: pull sentences from the generator.
    void (async () => {
      try {
        for await (const piece of this.generator.generate(ctx, s.abort.signal)) {
          if (s.abort.signal.aborted) break;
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
      if (spoken && !this.paused) s.index++;
    }

    const completed = !s.abort.signal.aborted;
    this.session = null;
    this.events.onStatus('idle');
    this.events.onEnd(n.location, completed);
    await this.playNext();
  }
}
