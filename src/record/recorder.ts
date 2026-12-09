import type { WalkerState } from '../geo/types';
import type { SensorCapabilities, SensorSink, SensorSource } from '../sensors/types';

/** One recorded event. Times are ms since the trip started. */
export type TripEvent =
  | { t: number; k: 'fix'; d: import('../sensors/types').Fix }
  | { t: number; k: 'heading'; d: import('../sensors/types').HeadingReading }
  /** Inertial samples packed as [t, yawRate, accV] to keep logs small. */
  | { t: number; k: 'motion'; d: [number, number, number][] }
  | { t: number; k: 'step' }
  | { t: number; k: 'gnss'; d: import('../sensors/types').GnssStatus }
  /** Fused walker state (5 per second), for comparing against raw GPS. */
  | { t: number; k: 'state'; d: { lat: number; lng: number; acc: number | null; spd: number | null; crs: number | null; hdg: number | null } }
  /** Anything the app decided: arrival, story start/end, turn, intent change, skip… */
  | { t: number; k: 'app'; d: { type: string; [key: string]: unknown } };

export interface TripLog {
  version: 1;
  id: string;
  startedAt: string;
  userAgent: string;
  capabilities: SensorCapabilities | null;
  note?: string;
  events: TripEvent[];
}

/**
 * Records a walk for field testing: every raw sensor reading, the fused
 * state and every decision the app made. The log can be downloaded, uploaded
 * to the story server, and replayed through the whole pipeline at a desk.
 */
export class TripRecorder {
  readonly log: TripLog;
  private t0: number;
  private lastState = -Infinity;

  constructor(now = performance.now()) {
    this.t0 = now;
    this.log = {
      version: 1,
      id: `${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
      startedAt: new Date().toISOString(),
      userAgent: typeof navigator === 'undefined' ? 'node' : navigator.userAgent,
      capabilities: null,
      events: [],
    };
  }

  private rel(t: number): number {
    return Math.round((t - this.t0) * 10) / 10;
  }

  /** Wraps a sensor source so everything it reports is recorded on the way to the filter. */
  tap(source: SensorSource): SensorSource {
    return {
      start: async (sink: SensorSink) => {
        const caps = await source.start({
          fix: (f) => {
            this.log.events.push({ t: this.rel(f.t), k: 'fix', d: { ...f, t: this.rel(f.t) } });
            sink.fix(f);
          },
          heading: (h) => {
            this.log.events.push({ t: this.rel(h.t), k: 'heading', d: { ...h, t: this.rel(h.t) } });
            sink.heading(h);
          },
          motion: (batch) => {
            if (batch.length) {
              this.log.events.push({
                t: this.rel(batch[0].t),
                k: 'motion',
                d: batch.map((m) => [this.rel(m.t), round(m.yawRate, 2), round(m.accV, 3)]),
              });
            }
            sink.motion(batch);
          },
          step: (t) => {
            this.log.events.push({ t: this.rel(t), k: 'step' });
            sink.step(t);
          },
          gnss: (g) => {
            this.log.events.push({ t: this.rel(performance.now()), k: 'gnss', d: g });
            sink.gnss(g);
          },
        });
        this.log.capabilities = caps;
        return caps;
      },
      stop: () => source.stop(),
    };
  }

  state(s: WalkerState, now = performance.now()): void {
    if (!s.position || now - this.lastState < 200) return;
    this.lastState = now;
    this.log.events.push({
      t: this.rel(now),
      k: 'state',
      d: { lat: round(s.position.lat, 7), lng: round(s.position.lng, 7), acc: r1(s.accuracy), spd: r1(s.speed), crs: r1(s.course), hdg: r1(s.heading) },
    });
  }

  app(type: string, data: Record<string, unknown> = {}, now = performance.now()): void {
    this.log.events.push({ t: this.rel(now), k: 'app', d: { type, ...data } });
  }

  get durationSeconds(): number {
    const last = this.log.events[this.log.events.length - 1];
    return last ? last.t / 1000 : 0;
  }

  toJSON(): string {
    return JSON.stringify(this.log);
  }
}

const round = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;
const r1 = (v: number | null) => (v === null ? null : round(v, 1));

/** Parses and sanity-checks a trip file. */
export function parseTrip(raw: unknown): TripLog {
  const t = raw as TripLog;
  if (!t || t.version !== 1 || !Array.isArray(t.events)) throw new Error('Not a City Stories trip log (version 1)');
  return t;
}
