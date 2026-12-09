import { bearingDegrees, distanceMeters, normalize, offset, type LatLng } from '../geo/math';
import { emptyState, type WalkerListener, type WalkerSource, type WalkerState } from '../geo/types';

/**
 * Desktop simulator: lets you test the whole flow without walking.
 * Click a point to walk there, arrow keys / WASD to step, Q / E to turn your head.
 */
export class SimWalkerSource implements WalkerSource {
  private state: WalkerState = emptyState();
  private target: LatLng | null = null;
  private route: LatLng[] = [];
  /** While this returns true, auto-walk waits (e.g. a story is playing). */
  pauseWhile: () => boolean = () => false;
  /** "Walk the route" fast-forwards time 10×; the walker still reports a normal walking pace. */
  private routeTimeScale = 10;
  private walkingSpeed = 1.4;
  private routeActive = false;
  private timer: number | null = null;
  private listener: WalkerListener = () => {};
  private headOffset = 0; // where you look relative to where you walk
  private keyHandler = (e: KeyboardEvent) => this.onKey(e);

  constructor(start: LatLng, private speedMps = 1.4 * 4 /* 4x walking speed for quick testing */) {
    this.state = { ...this.state, position: start, accuracy: 5, course: 0, heading: 0 };
  }

  async start(listener: WalkerListener): Promise<void> {
    this.listener = listener;
    window.addEventListener('keydown', this.keyHandler);
    const tickMs = 250;
    this.timer = window.setInterval(() => this.tick(tickMs / 1000), tickMs);
    this.emit();
  }

  stop(): void {
    window.removeEventListener('keydown', this.keyHandler);
    if (this.timer !== null) clearInterval(this.timer);
  }

  walkTo(p: LatLng): void {
    this.route = [];
    this.routeActive = false;
    this.target = p;
  }

  /** Walks through the points in order, waiting at each one while pauseWhile() is true. */
  walkRoute(points: LatLng[]): void {
    this.route = [...points];
    this.routeActive = true;
    this.target = this.route.shift() ?? null;
  }


  private tick(dt: number): void {
    const pos = this.state.position;
    if (this.routeActive && this.pauseWhile()) return;
    if (!pos || !this.target) {
      if (this.state.speed) {
        this.state = { ...this.state, speed: 0 };
        this.emit();
      }
      return;
    }
    const d = distanceMeters(pos, this.target);
    // Route mode: move 10× faster in time, but report walking speed so intent, ETA and
    // story length behave as they would for a real walker.
    const speed = this.routeActive ? this.walkingSpeed : this.speedMps;
    const step = (this.routeActive ? this.walkingSpeed * this.routeTimeScale : this.speedMps) * dt;
    const course = bearingDegrees(pos, this.target);
    const next = d <= step ? this.target : offset(pos, step, course);
    if (d <= step) {
      this.target = this.route.shift() ?? null;
      if (!this.target) this.routeActive = false;
    }
    this.move(next, course, speed);
  }

  private move(p: LatLng, course: number, speed: number): void {
    this.state = {
      ...this.state,
      position: p,
      course,
      speed,
      heading: normalize(course + this.headOffset),
      timestamp: Date.now(),
    };
    this.emit();
  }

  private onKey(e: KeyboardEvent): void {
    const pos = this.state.position;
    if (!pos) return;
    const dirs: Record<string, number> = {
      ArrowUp: 0, w: 0, ArrowRight: 90, d: 90, ArrowDown: 180, s: 180, ArrowLeft: 270, a: 270,
    };
    if (e.key in dirs) {
      this.target = null;
      this.route = [];
      this.routeActive = false;
      this.move(offset(pos, 8, dirs[e.key]), dirs[e.key], this.speedMps);
      e.preventDefault();
    } else if (e.key === 'q' || e.key === 'e') {
      this.headOffset = normalize(this.headOffset + (e.key === 'q' ? -20 : 20));
      this.state = { ...this.state, heading: normalize((this.state.course ?? 0) + this.headOffset) };
      this.emit();
    }
  }

  private emit(): void {
    this.listener(this.state);
  }
}
