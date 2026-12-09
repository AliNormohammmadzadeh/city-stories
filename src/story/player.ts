import { relativeDirection } from '../geo/math';
import type { WalkerState } from '../geo/types';
import type { MarkedLocation } from '../locations/types';
import type { NearbyLocation } from '../proximity/engine';
import type { Narrator } from '../speech/narrator';
import type { StoryContext, StoryGenerator } from './types';

export interface PlayerEvents {
  onStart(location: MarkedLocation): void;
  onText(text: string): void;
  onEnd(location: MarkedLocation): void;
}

/**
 * Plays one story at a time. Places reached while a story is playing are
 * queued and played afterwards if the walker is still close to them.
 */
export class StoryPlayer {
  private queue: NearbyLocation[] = [];
  private current: AbortController | null = null;
  private visited: string[] = [];

  constructor(
    private generator: StoryGenerator,
    private narrator: Narrator,
    private allLocations: () => MarkedLocation[],
    private walker: () => WalkerState,
    private stillNear: (id: string) => boolean,
    private events: PlayerEvents,
  ) {}

  get busy(): boolean {
    return this.current !== null;
  }

  enqueue(n: NearbyLocation): void {
    if (this.queue.some((q) => q.location.id === n.location.id)) return;
    this.queue.push(n);
    if (!this.current) void this.playNext();
  }

  stop(): void {
    this.queue = [];
    this.current?.abort();
    this.narrator.stop();
  }

  private async playNext(): Promise<void> {
    const n = this.queue.shift();
    if (!n) return;
    if (!this.stillNear(n.location.id)) return this.playNext();

    const ctrl = new AbortController();
    this.current = ctrl;
    const ctx = this.buildContext(n);
    this.visited.push(n.location.id);
    this.events.onStart(n.location);
    try {
      for await (const piece of this.generator.generate(ctx, ctrl.signal)) {
        if (ctrl.signal.aborted) break;
        this.events.onText(piece);
        await this.narrator.say(piece, ctrl.signal);
      }
    } catch (err) {
      console.error('Story generation failed', err);
    } finally {
      this.current = null;
      this.events.onEnd(n.location);
    }
    if (!ctrl.signal.aborted) await this.playNext();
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
      visitedIds: [...this.visited],
      nextLocation,
      language: 'en',
      now: new Date(),
    };
  }
}
