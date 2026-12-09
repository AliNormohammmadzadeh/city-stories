import type { SensorCapabilities, SensorSink, SensorSource } from '../sensors/types';
import type { TripLog } from './recorder';

/**
 * Plays a recorded trip's raw sensor readings back into the fusion filter
 * with the original timing (or faster), so a field walk can be re-run at a
 * desk: same filter, same intent engine, same stories.
 */
export class ReplaySensorSource implements SensorSource {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  onEnd?: () => void;

  constructor(private trip: TripLog, private speed = 1, private clock: () => number = () => performance.now()) {}

  async start(sink: SensorSink): Promise<SensorCapabilities> {
    const events = this.trip.events.filter((e) => e.k !== 'state' && e.k !== 'app');
    const start = this.clock();
    // Recorded times are relative to the trip start; shift them so the filter sees "now".
    const at = (t: number) => start + t / this.speed;
    let i = 0;
    const pump = () => {
      if (this.stopped) return;
      const now = this.clock();
      while (i < events.length && at(events[i].t) <= now) {
        const e = events[i++];
        switch (e.k) {
          case 'fix':
            sink.fix({ ...e.d, t: at(e.d.t) });
            break;
          case 'heading':
            sink.heading({ ...e.d, t: at(e.d.t) });
            break;
          case 'motion':
            sink.motion(e.d.map(([t, yawRate, accV]) => ({ t: at(t), yawRate, accV })));
            break;
          case 'step':
            sink.step(at(e.t));
            break;
          case 'gnss':
            sink.gnss(e.d);
            break;
        }
      }
      if (i >= events.length) return this.onEnd?.();
      this.timer = setTimeout(pump, Math.max(0, Math.min(50, at(events[i].t) - now)));
    };
    pump();
    return this.trip.capabilities ?? { platform: 'web', fusedProvider: 'replay', gyroscope: true, compass: true, stepEvents: false, dualFrequencyCapable: null };
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }
}
