/**
 * Step detector from vertical acceleration (gravity removed), for phones
 * where the OS step counter is too slow (iOS pedometer reports every few
 * seconds) or missing (web). A step is a peak above a threshold, at least
 * 250 ms after the previous one. Tracks cadence (steps/s).
 */
export class StepDetector {
  private lastStepT = -Infinity;
  private prev = 0;
  private prev2 = 0;
  private smooth = 0;
  private intervals: number[] = [];
  count = 0;

  constructor(private threshold = 1.1 /* m/s² */, private minIntervalMs = 250) {}

  /** Feed one sample; returns true when a step is detected. */
  push(accV: number, t: number): boolean {
    this.smooth = this.smooth * 0.6 + accV * 0.4;
    const isPeak = this.prev > this.prev2 && this.prev >= this.smooth && this.prev > this.threshold;
    this.prev2 = this.prev;
    this.prev = this.smooth;
    if (!isPeak || t - this.lastStepT < this.minIntervalMs) return false;
    this.registerStep(t);
    return true;
  }

  /** For OS step events (Android step detector). */
  registerStep(t: number): void {
    if (this.lastStepT > -Infinity) {
      this.intervals.push(t - this.lastStepT);
      if (this.intervals.length > 6) this.intervals.shift();
    }
    this.lastStepT = t;
    this.count++;
  }

  /** Steps per second, or 0 if no step lately. */
  cadence(now: number): number {
    if (now - this.lastStepT > 1500 || this.intervals.length < 2) return 0;
    const sorted = [...this.intervals].filter((i) => i < 1500).sort((a, b) => a - b);
    if (!sorted.length) return 0;
    return 1000 / sorted[Math.floor(sorted.length / 2)];
  }

  msSinceStep(now: number): number {
    return now - this.lastStepT;
  }
}
