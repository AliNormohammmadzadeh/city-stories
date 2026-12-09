import { describe, expect, it } from 'vitest';
import { FusedWalkerSource } from '../src/fusion/fusedSource';
import { HeadingFilter } from '../src/fusion/kalman';
import { StepDetector } from '../src/fusion/steps';
import { angleDiff, distanceMeters, offset, type LatLng } from '../src/geo/math';
import type { WalkerState } from '../src/geo/types';
import type { SensorSink, SensorSource } from '../src/sensors/types';

/** Deterministic noise. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}
function gauss(r: () => number) {
  return Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
}

class FakeSensors implements SensorSource {
  sink!: SensorSink;
  async start(sink: SensorSink) {
    this.sink = sink;
    return { platform: 'web' as const, fusedProvider: 'test', gyroscope: true, compass: true, stepEvents: true, dualFrequencyCapable: null };
  }
  stop() {}
}

/**
 * Simulates 60 s of walking at 1.3 m/s: 30 s east, a sharp left turn, 30 s north.
 * GPS at 1 Hz with 8 m noise and a 25 m multipath jump; compass with 8° noise;
 * gyro with a 1.5°/s bias; steps at 1.85 Hz.
 */
async function simulate() {
  const r = rng(42);
  const sensors = new FakeSensors();
  const fused = new FusedWalkerSource(sensors, { stride: 0.7 });
  const out: { t: number; s: WalkerState; truth: LatLng; heading: number }[] = [];
  let latest: WalkerState | null = null;
  await fused.start((s) => (latest = s), { autoTick: false });

  const start: LatLng = { lat: 50.1106, lng: 8.6818 };
  let truth = start;
  let heading = 90;
  const v = 1.3;
  const cadence = 1.85;
  let nextStep = 0;
  let gpsErr = { x: 0, y: 0 };
  let gpsRaw: number[] = [];
  for (let t = 0; t <= 60_000; t += 10) {
    if (t % 20 !== 0 && t % 50 !== 0) continue;
    // Truth: turn left over 1 s at t = 30 s
    if (t % 20 === 0) {
      const prevHeading = heading;
      if (t >= 30_000 && t < 31_000) heading = 90 - ((t - 30_000) / 1000) * 90;
      if (t >= 31_000) heading = 0;
      const yawRate = (angleDiff(prevHeading, heading) / 20) * 1000;
      truth = offset(truth, v * 0.02, heading);
      sensors.sink.motion([{ t, yawRate: yawRate + 1.5 + gauss(r) * 0.8, accV: 0 }]);
    }
    if (t >= nextStep) {
      sensors.sink.step(t);
      nextStep = t + 1000 / cadence;
    }
    if (t % 100 === 0) sensors.sink.heading({ heading: heading + gauss(r) * 8, accuracy: 10, t });
    if (t % 1000 === 0) {
      // GPS error is correlated over time, like real receivers.
      gpsErr = { x: gpsErr.x * 0.7 + gauss(r) * 5, y: gpsErr.y * 0.7 + gauss(r) * 5 };
      let fix = offset(offset(truth, gpsErr.x, 90), gpsErr.y, 0);
      if (t === 45_000) fix = offset(truth, 25, 270); // multipath jump
      gpsRaw.push(distanceMeters(fix, truth));
      fused.onFix({ ...fix, accuracy: 8, speed: null, speedAccuracy: null, course: null, courseAccuracy: null, t, source: 'web' });
    }
    if (t % 50 === 0) {
      fused.tick(t);
      if (latest) out.push({ t, s: latest, truth, heading });
    }
  }
  return { out, gpsRaw, fused };
}

describe('sensor fusion', () => {
  it('gives a position every 50 ms that is closer to the truth than raw GPS', async () => {
    const { out, gpsRaw } = await simulate();
    const after = out.filter((o) => o.t > 5000);
    // 20 updates per second
    expect(out.filter((o) => o.t >= 10_000 && o.t < 11_000)).toHaveLength(20);
    const fusedErr = after.map((o) => distanceMeters(o.s.position!, o.truth));
    const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
    console.info(`fused mean error ${mean(fusedErr).toFixed(1)} m, max ${Math.max(...fusedErr).toFixed(1)} m; raw GPS mean ${mean(gpsRaw.slice(5)).toFixed(1)} m`);
    expect(mean(fusedErr)).toBeLessThan(mean(gpsRaw.slice(5)));
    expect(Math.max(...fusedErr)).toBeLessThan(15); // the 25 m multipath jump is rejected
  });

  it('tracks heading through a sharp turn despite gyro bias and noisy compass', async () => {
    const { out, fused } = await simulate();
    const at = (t: number) => out.find((o) => o.t === t)!;
    expect(Math.abs(angleDiff(at(25_000).s.heading!, 90))).toBeLessThan(8);
    // Within 0.5 s after the turn ends, heading is already north
    expect(Math.abs(angleDiff(at(31_500).s.heading!, 0))).toBeLessThan(10);
    expect(fused.diagnostics.gyroBias).toBeGreaterThan(0.5); // it learned the bias
  });

  it('heading filter treats a compass spike as disturbance', () => {
    const h = new HeadingFilter();
    h.init(90, 4);
    for (let i = 0; i < 20; i++) {
      h.predict(0, 0.05);
      h.updateCompass(90, 8);
    }
    h.updateCompass(200, 8); // tram line nearby
    expect(Math.abs(angleDiff(h.heading, 90))).toBeLessThan(10);
  });
});

describe('step detector', () => {
  it('counts steps from vertical acceleration and measures cadence', () => {
    const d = new StepDetector();
    let steps = 0;
    for (let t = 0; t < 10_000; t += 20) {
      const acc = 2.5 * Math.sin((2 * Math.PI * 1.8 * t) / 1000);
      if (d.push(acc, t)) steps++;
    }
    expect(steps).toBeGreaterThanOrEqual(16);
    expect(steps).toBeLessThanOrEqual(19);
    expect(d.cadence(10_000)).toBeGreaterThan(1.6);
  });
});

describe('sensor fusion without working step sensing', () => {
  it('still tracks a walk from GPS alone (no false "standing still")', async () => {
    const sensors = new FakeSensors();
    const fused = new FusedWalkerSource(sensors);
    let latest: WalkerState | null = null;
    await fused.start((s) => (latest = s), { autoTick: false });
    let p: LatLng = { lat: 50.1106, lng: 8.6818 };
    for (let t = 0; t <= 20_000; t += 50) {
      // Gyro and accelerometer report, but nothing that looks like a step (e.g. emulator, phone in a bag).
      if (t % 100 === 0) sensors.sink.motion([{ t, yawRate: 0, accV: 0.003 }]);
      if (t % 1000 === 0) {
        p = offset(p, 1.4, 90);
        fused.onFix({ ...p, accuracy: 3, speed: null, speedAccuracy: null, course: null, courseAccuracy: null, t, source: 'android-gps' });
      }
      fused.tick(t);
    }
    expect(latest!.speed!).toBeGreaterThan(0.9);
    expect(latest!.course).not.toBeNull();
  });
});

describe('sensor fusion with late ticks', () => {
  it('keeps the right speed when the phone only manages a tick every 2 s', async () => {
    const sensors = new FakeSensors();
    const fused = new FusedWalkerSource(sensors);
    let latest: WalkerState | null = null;
    await fused.start((s) => (latest = s), { autoTick: false });
    let p: LatLng = { lat: 50.1136, lng: 8.687 };
    for (let t = 0; t <= 60_000; t += 50) {
      if (t % 1000 === 0) {
        p = offset(p, 1.8, 180);
        fused.onFix({ ...p, accuracy: 2, speed: null, speedAccuracy: null, course: null, courseAccuracy: null, t, source: 'android-gps' });
      }
      if (t % 2000 === 0) fused.tick(t); // busy phone: timers fire late
    }
    expect(latest!.speed!).toBeGreaterThan(1.5);
    expect(latest!.speed!).toBeLessThan(2.1);
  });
});
