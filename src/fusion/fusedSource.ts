import { emptyState, type WalkerListener, type WalkerSource, type WalkerState } from '../geo/types';
import { angleDiff } from '../geo/math';
import type { Fix, GnssStatus, SensorCapabilities, SensorSource } from '../sensors/types';
import { LocalFrame } from './enu';
import { HeadingFilter, PositionFilter } from './kalman';
import { StepDetector } from './steps';

export interface FusionDiagnostics {
  capabilities: SensorCapabilities | null;
  gnss: GnssStatus | null;
  lastFix: Fix | null;
  steps: number;
  cadence: number;
  strideLength: number;
  headingStd: number;
  gyroBias: number;
  magneticDisturbance: boolean;
  rejectedFixes: number;
}

export interface FusionOptions {
  tickMs: number;
  /** Starting stride length in metres; learned from GPS while walking. */
  stride: number;
}

/**
 * Turns raw sensors into a smooth walker state every 50 ms:
 * - position/velocity: Kalman filter, corrected by GPS (≈1 Hz), step-based
 *   velocity along the heading, and "standing still" when no steps
 * - heading: gyro-driven filter corrected by the compass
 * GPS alone updates about once a second and jumps in narrow streets; between
 * fixes the filter carries you forward with steps + heading.
 */
export class FusedWalkerSource implements WalkerSource {
  private pos = new PositionFilter();
  private head = new HeadingFilter();
  private steps = new StepDetector();
  private frame: LocalFrame | null = null;
  private listener: WalkerListener = () => {};
  private timer: number | null = null;
  private lastTick = 0;
  private lastMotionT = 0;
  private hasGyro = false;
  private motionSeen = false;
  private gpsMovingAt = -Infinity;
  private opts: FusionOptions;
  private diag: FusionDiagnostics;

  constructor(private sensors: SensorSource, opts: Partial<FusionOptions> = {}) {
    this.opts = { tickMs: 50, stride: 0.7, ...opts };
    this.diag = {
      capabilities: null,
      gnss: null,
      lastFix: null,
      steps: 0,
      cadence: 0,
      strideLength: this.opts.stride,
      headingStd: 999,
      gyroBias: 0,
      magneticDisturbance: false,
      rejectedFixes: 0,
    };
  }

  get diagnostics(): FusionDiagnostics {
    return this.diag;
  }

  async start(listener: WalkerListener, opts: { autoTick?: boolean } = {}): Promise<void> {
    this.listener = listener;
    this.diag.capabilities = await this.sensors.start({
      fix: (f) => this.onFix(f),
      heading: (h) => {
        this.head.updateCompass(h.heading, h.accuracy);
        // Without a gyro, the compass alone drives heading; with one, the gyro predicts between readings.
      },
      motion: (batch) => {
        this.motionSeen = true;
        for (const m of batch) {
          const dt = this.lastMotionT ? (m.t - this.lastMotionT) / 1000 : 0;
          this.lastMotionT = m.t;
          if (dt > 0 && dt < 0.5) {
            this.hasGyro = true;
            this.head.predict(m.yawRate, dt);
          }
          if (!this.diag.capabilities?.stepEvents) this.steps.push(m.accV, m.t);
        }
      },
      step: (t) => this.steps.registerStep(t),
      gnss: (g) => (this.diag.gnss = g),
    });
    this.lastTick = performance.now();
    if (opts.autoTick !== false) this.timer = globalThis.setInterval(() => this.tick(), this.opts.tickMs) as unknown as number;
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.sensors.stop();
  }

  /** Exposed for tests and replays: process one fix. */
  onFix(f: Fix): void {
    this.diag.lastFix = f;
    if (!this.frame) this.frame = new LocalFrame(f);
    const [x, y] = this.frame.toXY(f);
    const r = Math.max(2, f.accuracy) ** 2;
    if (!this.pos.initialized) {
      this.pos.init(x, y, r);
      return;
    }
    // Bring the filter up to the fix's time first, so the time between fixes is right
    // even when the 50 ms ticks run late.
    if (f.t > this.lastTick && this.lastTick > 0) {
      this.pos.predict(Math.min((f.t - this.lastTick) / 1000, 30));
      this.lastTick = f.t;
    }
    // Gate obvious jumps (multipath in narrow streets): > 4σ away is ignored unless the filter is unsure.
    const d2 = this.pos.update2(0, x, y, r, 16);
    if (d2 > 16) {
      this.diag.rejectedFixes++;
      // Too many rejections in a row means we are the ones who are wrong: accept with inflated noise.
      if (this.diag.rejectedFixes % 3 === 0) this.pos.update2(0, x, y, r * 4);
    }
    if ((f.speed ?? 0) > 0.7) this.gpsMovingAt = f.t;
    // GPS velocity when the receiver is confident (it is Doppler-based, very good when moving).
    if (f.speed !== null && f.course !== null && f.speed > 0.5) {
      const sa = f.speedAccuracy ?? 0.6;
      const rad = (f.course * Math.PI) / 180;
      this.pos.update2(2, f.speed * Math.sin(rad), f.speed * Math.cos(rad), Math.max(0.15, sa) ** 2);
      // Learn the stride length from GPS speed ÷ cadence.
      const cad = this.steps.cadence(f.t);
      if (cad > 1 && sa < 0.5) {
        const stride = f.speed / cad;
        if (stride > 0.4 && stride < 1.1) this.diag.strideLength = this.diag.strideLength * 0.9 + stride * 0.1;
      }
    }
    // Without gyro, nudge heading toward course while walking.
    if (!this.hasGyro && f.course !== null && (f.speed ?? 0) > 0.8 && !this.head.initialized) this.head.init(f.course);
  }

  /** Exposed for tests and replays: advance the filter to time `now` and emit. */
  tick(now = performance.now()): void {
    if (this.lastTick > now) this.lastTick = now;
    const dt = (now - this.lastTick) / 1000;
    this.lastTick = now;
    if (!this.pos.initialized || !this.frame) return;
    // Predict over the real elapsed time. Ticks can be late (busy phone, throttled
    // timers); predicting less time than really passed makes GPS movement look
    // faster than it is. Beyond 30 s the walker could have done anything.
    this.pos.predict(Math.min(dt, 30));

    const cadence = this.steps.cadence(now);
    const sinceStep = this.steps.msSinceStep(now);
    this.diag.cadence = cadence;
    this.diag.steps = this.steps.count;
    this.diag.headingStd = this.head.std;
    this.diag.gyroBias = this.head.bias;
    this.diag.magneticDisturbance = this.head.disturbed > 3;

    if (cadence > 0 && this.head.initialized && this.head.std < 30) {
      // Pedestrian dead reckoning: speed from steps, direction from heading (phone held facing forward).
      // If the filter's own course disagrees strongly (walking while looking back), don't force it.
      const v = cadence * this.diag.strideLength;
      const courseNow = this.pos.speed > 0.4 ? this.pos.course : this.head.heading;
      if (Math.abs(angleDiff(courseNow, this.head.heading)) < 70) {
        const rad = (this.head.heading * Math.PI) / 180;
        this.pos.update2(2, v * Math.sin(rad), v * Math.cos(rad), 0.35 ** 2);
      }
    } else if (
      sinceStep > 2000 &&
      this.steps.count > 0 &&
      (this.motionSeen || this.diag.capabilities?.stepEvents) &&
      now - this.gpsMovingAt > 3000
    ) {
      // Standing still: hold position steady (stops GPS wander from looking like walking).
      // Only once this phone has shown it can detect steps, and GPS doesn't say we're moving,
      // so a phone whose step sensing never works still tracks a walk from GPS alone.
      this.pos.update2(2, 0, 0, 0.12 ** 2);
    }

    const p = this.frame.toLatLng(this.pos.x[0], this.pos.x[1]);
    const speed = this.pos.speed;
    const state: WalkerState = {
      ...emptyState(),
      position: p,
      accuracy: this.pos.positionStd,
      speed,
      course: speed > 0.3 ? this.pos.course : null,
      heading: this.head.initialized ? this.head.heading : null,
      timestamp: Date.now(),
    };
    this.listener(state);
  }
}
