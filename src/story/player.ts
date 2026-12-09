import { relativeDirection } from '../geo/math';
import type { WalkerState } from '../geo/types';
import type { MarkedLocation } from '../locations/types';
import type { NearbyLocation } from '../proximity/engine';
import type { Narrator } from '../speech/narrator';
import type { StoryContext, StoryGenerator } from './types';

export type PlayerStatus = 'idle' | 'generating' | 'speaking' | 'paused';

export interface PlayerEvents {
  onStart(location: MarkedLocation): void;
  /** Full list of sentences so far, and which one is being spoken. */
  onProgress(sentences: string[], speakingIndex: number): void;
  onStatus(status: PlayerStatus): void;
  onEnd(location: MarkedLocation, completed: boolean): void;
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

  constructor(
    private generator: StoryGenerator,
    private narrator: Narrator,
    private allLocations: () => MarkedLocation[],
    private walker: () => WalkerState,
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

  enqueue(n: NearbyLocation): void {
    if (this.session?.location.id === n.location.id) return;
    if (this.queue.some((q) => q.location.id === n.location.id)) return;
    this.queue.push(n);
    if (!this.session) void this.playNext();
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
    const ctx = this.buildContext(n);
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
      if (s.index >= s.sentences.length) {
        if (s.done) break;
        this.events.onStatus('generating');
        await waitForChange();
        continue;
      }
      this.events.onStatus('speaking');
      this.events.onProgress(s.sentences, s.index);
      const spoken = await this.narrator.say(s.sentences[s.index], s.abort.signal);
      if (spoken && !this.paused) s.index++;
    }

    const completed = !s.abort.signal.aborted;
    this.session = null;
    this.events.onStatus('idle');
    this.events.onEnd(n.location, completed);
    await this.playNext();
  }

  private buildContext(n: NearbyLocation): StoryContext {
    const w = this.walker();
    const facing = w.heading ?? w.course;
    const ordered = this.allLocations()
      .filter((l) => l.order !== undefined)
      .sort((a, b) => a.order! - b.order!);
    const visitedSet = new Set([...this.visited, n.location.id]);
    const nextLocation =
      n.location.order !== undefined
        ? ordered.find((l) => l.order! > n.location.order! && !visitedSet.has(l.id)) ?? null
        : null;
    return {
      location: n.location,
      distanceMeters: n.distance,
      relativeDirection: facing === null ? null : relativeDirection(facing, n.bearing),
      walkerHeading: w.heading,
      walkerCourse: w.course,
      visitedIds: this.visited.filter((id) => id !== n.location.id),
      nextLocation,
      language: 'en',
      now: new Date(),
    };
  }
}
