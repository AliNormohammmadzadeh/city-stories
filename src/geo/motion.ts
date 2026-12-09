import type { MotionEvent } from '../../shared/types';
import { angleDiff, compassName, normalize } from './math';
import type { WalkerState } from './types';
import type { NearbyLocation } from '../proximity/engine';

export interface MotionOptions {
  /** Degrees the walking direction must change to count as a turn. */
  turnDegrees: number;
  /** Degrees for a U-turn. */
  reverseDegrees: number;
  /** The new direction must hold this long before we believe it (filters glances and wobble). */
  holdMs: number;
  /** Quiet time after an event, so we don't chatter. */
  cooldownMs: number;
  /** Below this speed (m/s) the walker counts as standing. */
  stopSpeed: number;
  stopHoldMs: number;
  /** A place counts as "in front of you" within this angle of travel and distance. */
  aimDegrees: number;
  aimMaxMeters: number;
}

const DEFAULTS: MotionOptions = {
  turnDegrees: 55,
  reverseDegrees: 140,
  holdMs: 1500,
  cooldownMs: 8000,
  stopSpeed: 0.35,
  stopHoldMs: 4000,
  aimDegrees: 28,
  aimMaxMeters: 400,
};

interface Sample {
  t: number;
  dir: number;
}

/**
 * Notices quick changes in how someone walks: turns, U-turns, stopping,
 * starting again, and which place they now seem to be walking towards.
 *
 * Travel direction comes from the compass while moving (updates many times a
 * second, so a turn shows up within ~1.5 s) and falls back to the GPS course.
 * A change only counts once it has held for `holdMs`, so glancing around or
 * GPS wobble doesn't trigger anything.
 */
export class MotionDetector {
  private o: MotionOptions;
  private samples: Sample[] = [];
  /** The direction we last settled on. */
  private settled: number | null = null;
  private lastEventAt = -Infinity;
  private moving = false;
  private slowSince: number | null = null;
  private aimId: string | null = null;

  constructor(opts: Partial<MotionOptions> = {}) {
    this.o = { ...DEFAULTS, ...opts };
  }

  /** Current best estimate of travel direction, or null when standing still / unknown. */
  get direction(): number | null {
    return this.moving ? this.settled : null;
  }

  /**
   * Feed every walker update. `nearby` is the list of places sorted by distance,
   * `skipIds` are places not worth pointing at (already heard).
   */
  update(s: WalkerState, nearby: NearbyLocation[] = [], skipIds: ReadonlySet<string> = new Set(), now = Date.now()): MotionEvent | null {
    const speed = s.speed ?? 0;
    const travel = this.travelDirection(s, speed);

    // Standing / walking
    if (speed < this.o.stopSpeed) {
      this.slowSince ??= now;
      if (this.moving && now - this.slowSince >= this.o.stopHoldMs) {
        this.moving = false;
        this.samples = [];
        return this.emit(now, { kind: 'stopped', description: 'stopped walking' }, true);
      }
      return null;
    }
    this.slowSince = null;
    if (travel === null) return null;

    this.samples.push({ t: now, dir: travel });
    this.samples = this.samples.filter((x) => now - x.t <= this.o.holdMs + 500);

    if (!this.moving) {
      this.moving = true;
      this.settled = travel;
      return this.emit(now, { kind: 'started', description: `started walking ${compassName(travel)}` }, false);
    }
    if (this.settled === null) {
      this.settled = travel;
      return null;
    }

    // Has the direction moved away from the settled one, and stayed there for holdMs?
    const held = this.samples.filter((x) => now - x.t <= this.o.holdMs);
    const spanOk = held.length >= 3 && now - held[0].t >= this.o.holdMs * 0.8;
    const away = held.every((x) => Math.abs(angleDiff(this.settled!, x.dir)) >= this.o.turnDegrees);
    if (spanOk && away) {
      const newDir = circularMean(held.map((x) => x.dir));
      const d = angleDiff(this.settled, newDir);
      this.settled = newDir;
      const aim = this.aimAt(newDir, nearby, skipIds);
      if (aim) this.aimId = aim.location.id;
      const kind = Math.abs(d) >= this.o.reverseDegrees ? 'reversed' : 'turned';
      const turn = kind === 'reversed' ? 'turned around' : d > 0 ? 'turned right' : 'turned left';
      const description = `${turn}, now walking ${compassName(newDir)}${aim ? ` towards ${aim.location.name}` : ''}`;
      return this.emit(now, { kind, description, towards: aim?.location.name }, true);
    }

    // Mid-turn (not yet held long enough): wait.
    if (Math.abs(angleDiff(this.settled, travel)) >= this.o.turnDegrees) return null;
    // Small drift: follow it slowly so later turns are measured from the real path.
    this.settled = normalize(this.settled + angleDiff(this.settled, travel) * 0.05);

    // Started heading for a different place without a sharp turn?
    const aim = this.aimAt(this.settled, nearby, skipIds);
    if (aim && aim.location.id !== this.aimId) {
      this.aimId = aim.location.id;
      return this.emit(now, { kind: 'heading-to', description: `now walking towards ${aim.location.name}`, towards: aim.location.name }, false);
    }
    return null;
  }

  private travelDirection(s: WalkerState, speed: number): number | null {
    // Phones are usually held facing the way you walk, and the compass reacts instantly.
    // Trust it unless it disagrees wildly with the GPS course (e.g. looking back over a shoulder).
    if (s.heading !== null && speed >= this.o.stopSpeed) {
      if (s.course === null || Math.abs(angleDiff(s.course, s.heading)) < 100) return s.heading;
    }
    return s.course;
  }

  private aimAt(dir: number, nearby: NearbyLocation[], skip: ReadonlySet<string>): NearbyLocation | null {
    let best: NearbyLocation | null = null;
    let bestScore = Infinity;
    for (const n of nearby) {
      if (skip.has(n.location.id) || n.distance > this.o.aimMaxMeters || n.distance < n.location.radiusMeters) continue;
      const off = Math.abs(angleDiff(dir, n.bearing));
      if (off > this.o.aimDegrees) continue;
      const score = off * 4 + n.distance / 10;
      if (score < bestScore) {
        best = n;
        bestScore = score;
      }
    }
    return best;
  }

  /** `important` events ignore the cooldown less strictly: they are always emitted, others respect it. */
  private emit(now: number, e: MotionEvent, important: boolean): MotionEvent | null {
    if (!important && now - this.lastEventAt < this.o.cooldownMs) return null;
    if (important && now - this.lastEventAt < this.o.cooldownMs / 3) return null;
    this.lastEventAt = now;
    return e;
  }
}

function circularMean(degs: number[]): number {
  let x = 0;
  let y = 0;
  for (const d of degs) {
    x += Math.cos((d * Math.PI) / 180);
    y += Math.sin((d * Math.PI) / 180);
  }
  return normalize((Math.atan2(y, x) * 180) / Math.PI);
}
