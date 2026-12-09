import type { DetailSection, MotionEvent, StoryDepth, WalkerIntent, WalkerMode } from '../../shared/types';
import { angleDiff } from '../geo/math';
import type { WalkerState } from '../geo/types';
import type { NearbyLocation } from '../proximity/engine';

export interface IntentOptions {
  /** Spread of "walking towards it": a place 35° off your course is ~60% as likely as one dead ahead, per second. */
  sigmaDeg: number;
  /** Seconds of memory: older evidence fades so a new direction wins within a few seconds. */
  memorySeconds: number;
  /** Places further than this aren't considered as destinations. */
  maxRangeMeters: number;
  /** Below this speed (m/s) we don't learn direction from movement. */
  movingSpeed: number;
  /** Above this (smoothed) speed the walker counts as hurrying. */
  hurrySpeed: number;
  standingSpeed: number;
  standingMs: number;
  /** Facing a place within this angle while slow, for lookHoldMs, counts as looking at it. */
  lookDegrees: number;
  lookHoldMs: number;
  lookRangeMeters: number;
  /** Extra weight for the next stop of the planned route. */
  routeBoost: number;
  turnBackMemoryMs: number;
}

const DEFAULTS: IntentOptions = {
  sigmaDeg: 35,
  memorySeconds: 8,
  maxRangeMeters: 600,
  movingSpeed: 0.45,
  hurrySpeed: 1.75,
  standingSpeed: 0.3,
  standingMs: 3000,
  lookDegrees: 22,
  lookHoldMs: 2000,
  lookRangeMeters: 120,
  routeBoost: 1.6,
  turnBackMemoryMs: 8000,
};

export interface Candidate {
  id: string;
  name: string;
  probability: number;
  distance: number;
  etaSeconds: number | null;
}

export interface IntentInput {
  heard: ReadonlySet<string>;
  /** Next stop on the planned route, gets a small prior boost. */
  routeNextId: string | null;
  /** Place whose radius the walker is inside, if any. */
  insideId: string | null;
}

const LOG_FLOOR = Math.log(0.02);

/**
 * Works out what the walker wants before they say it:
 * - where they are heading (a running Bayesian estimate over all unheard
 *   places, from how well each lines up with their direction of travel; old
 *   evidence fades so a turn shows up within seconds)
 * - how they move (hurrying, exploring, lingering, standing, turning back)
 * - what they look at while standing (phone heading held on a place)
 * - what they like (time spent per kind of place, skips and replays)
 * and turns that into what the next story needs: how deep, how long, and
 * which parts of the sight's background to lead with.
 */
export class IntentEngine {
  private o: IntentOptions;
  private scores = new Map<string, number>();
  private last: { t: number } | null = null;
  private speedAvg = 0;
  private slowSince: number | null = null;
  private look: { id: string; name: string; since: number } | null = null;
  private reversedAt = -Infinity;
  private dwellByKind = new Map<string, number>();
  private depthBias = 0;
  private cands: Candidate[] = [];
  private current: WalkerIntent = { mode: 'standing', summary: 'Just started.', depth: 'standard', focus: [], interests: [] };

  constructor(opts: Partial<IntentOptions> = {}) {
    this.o = { ...DEFAULTS, ...opts };
  }

  get intent(): WalkerIntent {
    return this.current;
  }

  /** Likely destinations, most likely first. */
  get candidates(): readonly Candidate[] {
    return this.cands;
  }

  update(w: WalkerState, nearby: NearbyLocation[], input: IntentInput, now = performance.now()): WalkerIntent {
    const dt = this.last ? Math.min(Math.max((now - this.last.t) / 1000, 0), 0.5) : 0;
    this.last = { t: now };
    const speed = w.speed ?? 0;
    this.speedAvg += (speed - this.speedAvg) * Math.min(1, dt / 4);

    // Standing still?
    if (speed < this.o.standingSpeed) this.slowSince ??= now;
    else if (speed > this.o.standingSpeed * 1.5) this.slowSince = null;
    const standing = this.slowSince !== null && now - this.slowSince >= this.o.standingMs;

    this.updateGoals(w, nearby, input, dt);
    this.updateLook(w, nearby, speed, now);

    // Interests: time spent slow inside a place, by kind of place.
    if (input.insideId && speed < this.o.movingSpeed * 2) {
      const kind = nearby.find((n) => n.location.id === input.insideId)?.location.category;
      if (kind) this.dwellByKind.set(kind, (this.dwellByKind.get(kind) ?? 0) + dt);
    }

    const top = this.cands[0];
    const mode: WalkerMode =
      now - this.reversedAt < this.o.turnBackMemoryMs
        ? 'turning-back'
        : standing
          ? input.insideId
            ? 'lingering'
            : 'standing'
          : this.speedAvg > this.o.hurrySpeed
            ? 'hurrying'
            : top && top.probability > 0.55 && speed >= this.o.movingSpeed
              ? 'heading-to'
              : 'exploring';

    const lookingAt = this.look && now - this.look.since >= this.o.lookHoldMs ? this.look.name : undefined;
    const interests = [...this.dwellByKind.entries()]
      .filter(([, s]) => s >= 60)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([k]) => k);

    this.current = {
      mode,
      summary: summarize(mode, speed, top, lookingAt, input.insideId ? nearby.find((n) => n.location.id === input.insideId)?.location.name : undefined),
      likelyDestination: top && top.probability >= 0.35 ? { name: top.name, probability: round2(top.probability), etaSeconds: top.etaSeconds } : undefined,
      lookingAt,
      depth: this.depthFor(mode, !!lookingAt),
      focus: focusFor(mode, !!lookingAt),
      interests,
    };
    return this.current;
  }

  /** A sharp U-turn: they may have missed something. */
  noteMotion(ev: MotionEvent, now = performance.now()): void {
    if (ev.kind === 'reversed') this.reversedAt = now;
  }

  /** The walker skipped a story: they want less. */
  noteSkip(): void {
    this.depthBias = clamp(this.depthBias - 0.4, -1, 1);
  }

  /** The walker replayed a story or listened to a deep dive: they want more. */
  noteWantsMore(): void {
    this.depthBias = clamp(this.depthBias + 0.3, -1, 1);
  }

  noteStoryCompleted(): void {
    this.depthBias = clamp(this.depthBias + 0.1, -1, 1);
  }

  /**
   * The place worth generating a story for ahead of time: likely enough and
   * close enough that the story would be ready on arrival.
   */
  prefetchCandidate(minProbability = 0.6, maxEtaSeconds = 60): Candidate | null {
    const c = this.cands[0];
    return c && c.probability >= minProbability && c.etaSeconds !== null && c.etaSeconds <= maxEtaSeconds ? c : null;
  }

  private updateGoals(w: WalkerState, nearby: NearbyLocation[], input: IntentInput, dt: number): void {
    const pool = nearby.filter(
      (n) => n.distance <= this.o.maxRangeMeters && !input.heard.has(n.location.id) && n.location.id !== input.insideId,
    );
    const ids = new Set(pool.map((n) => n.location.id));
    for (const id of [...this.scores.keys()]) if (!ids.has(id)) this.scores.delete(id);
    const floor = this.scores.size ? Math.min(...this.scores.values()) : 0;
    for (const id of ids) if (!this.scores.has(id)) this.scores.set(id, floor);

    const speed = w.speed ?? 0;
    const dir = w.course;
    if (dt > 0 && dir !== null && speed >= this.o.movingSpeed) {
      const fade = Math.exp(-dt / this.o.memorySeconds);
      const twoSigma2 = 2 * this.o.sigmaDeg ** 2;
      for (const n of pool) {
        const d = angleDiff(dir, n.bearing);
        const logL = Math.max(-(d * d) / twoSigma2, LOG_FLOOR);
        this.scores.set(n.location.id, this.scores.get(n.location.id)! * fade + logL * dt);
      }
    }

    // Posterior ∝ exp(score) × prior: route boost, mild preference for closer places, and
    // a place hidden behind a nearer one on the same line is less likely to be the goal
    // (you'd reach the nearer one first).
    const logPost = pool.map((n) => {
      const shadowed = pool.some((m) => m.distance < n.distance - 30 && Math.abs(angleDiff(m.bearing, n.bearing)) < 20);
      return (
        this.scores.get(n.location.id)! +
        (n.location.id === input.routeNextId ? Math.log(this.o.routeBoost) : 0) -
        n.distance / 800 +
        (shadowed ? Math.log(0.12) : 0)
      );
    });
    const max = Math.max(...logPost);
    const ws = logPost.map((l) => Math.exp(l - max));
    const sum = ws.reduce((a, b) => a + b, 0) || 1;
    const pace = Math.max(speed >= this.o.movingSpeed ? speed : 0, 1.1);
    this.cands = pool
      .map((n, i) => ({
        id: n.location.id,
        name: n.location.name,
        probability: ws[i] / sum,
        distance: n.distance,
        etaSeconds: Math.round(Math.max(0, n.distance - n.location.radiusMeters) / pace),
      }))
      .sort((a, b) => b.probability - a.probability);
  }

  private updateLook(w: WalkerState, nearby: NearbyLocation[], speed: number, now: number): void {
    if (w.heading === null || speed > 0.8) {
      this.look = null;
      return;
    }
    let best: NearbyLocation | null = null;
    let bestAngle = this.o.lookDegrees;
    for (const n of nearby) {
      if (n.distance > this.o.lookRangeMeters) break; // sorted by distance
      const a = Math.abs(angleDiff(w.heading, n.bearing));
      // Inside a place you're "looking at it" whichever way you face only if it's big; use the angle anyway.
      if (a < bestAngle) {
        best = n;
        bestAngle = a;
      }
    }
    if (!best) this.look = null;
    else if (this.look?.id !== best.location.id) this.look = { id: best.location.id, name: best.location.name, since: now };
  }

  private depthFor(mode: WalkerMode, looking: boolean): StoryDepth {
    const base = { hurrying: -1, lingering: 1, standing: 0.5, 'heading-to': 0, exploring: 0.2, 'turning-back': 0 }[mode];
    const score = base + (looking ? 0.3 : 0) + this.depthBias;
    return score <= -0.5 ? 'brief' : score >= 0.75 ? 'deep' : 'standard';
  }
}

function focusFor(mode: WalkerMode, looking: boolean): DetailSection[] {
  const f: DetailSection[] = [];
  if (looking) f.push('lookFor', 'architecture');
  if (mode === 'hurrying') f.push('highlights');
  if (mode === 'lingering' || mode === 'standing') f.push('stories', 'people');
  if (mode === 'exploring') f.push('stories', 'lookFor');
  return [...new Set(f)];
}

function summarize(mode: WalkerMode, speed: number, top: Candidate | undefined, lookingAt?: string, insideName?: string): string {
  const kmh = `${(speed * 3.6).toFixed(1)} km/h`;
  const towards = top && top.probability >= 0.35 ? `${top.name} (${Math.round(top.probability * 100)}% sure${top.etaSeconds !== null ? `, about ${top.etaSeconds} s away` : ''})` : null;
  const look = lookingAt ? `, looking at ${lookingAt}` : '';
  switch (mode) {
    case 'heading-to':
      return `Walking steadily at ${kmh} towards ${towards}.`;
    case 'hurrying':
      return `Walking fast at ${kmh}${towards ? ` towards ${towards}` : ''}.`;
    case 'lingering':
      return `Taking their time at ${insideName ?? 'this place'}${look}.`;
    case 'standing':
      return `Standing still${look}.`;
    case 'turning-back':
      return `Just turned back${towards ? `, now towards ${towards}` : ''}.`;
    case 'exploring':
      return `Wandering at ${kmh}${towards ? `, maybe towards ${towards}` : ', no clear destination yet'}${look}.`;
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round2 = (v: number) => Math.round(v * 100) / 100;
