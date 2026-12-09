import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MotionDetector } from '../src/geo/motion';
import { offset, type LatLng } from '../src/geo/math';
import { emptyState, type WalkerState } from '../src/geo/types';
import { parseLocations } from '../src/locations/loader';
import { ProximityEngine } from '../src/proximity/engine';

const locations = parseLocations(JSON.parse(readFileSync('public/locations.json', 'utf8')));
const engine = new ProximityEngine(locations);

const walk = (position: LatLng, heading: number, speed = 1.3): WalkerState => ({
  ...emptyState(),
  position,
  heading,
  course: heading,
  speed,
  accuracy: 5,
});

/** Feeds `seconds` of walking in one direction at 5 updates per second; returns events. */
function run(d: MotionDetector, start: LatLng, heading: number, seconds: number, t0: number, speed = 1.3) {
  const events = [];
  let p = start;
  for (let i = 0; i < seconds * 5; i++) {
    p = offset(p, speed / 5, heading);
    const e = d.update(walk(p, heading, speed), engine.nearby(p), new Set(), t0 + i * 200);
    if (e) events.push(e);
  }
  return { events, end: p, t: t0 + seconds * 1000 };
}

describe('MotionDetector', () => {
  const start = offset(locations.find((l) => l.id === 'roemerberg')!, 60, 0);

  it('notices a left turn within about 1.5 seconds', () => {
    const d = new MotionDetector();
    const a = run(d, start, 90, 12, 0);
    expect(a.events.map((e) => e.kind)).toContain('started');
    const b = run(d, a.end, 0, 3, a.t);
    const turn = b.events.find((e) => e.kind === 'turned');
    expect(turn?.description).toMatch(/^turned left, now walking north/);
  });

  it('notices a U-turn', () => {
    const d = new MotionDetector();
    const a = run(d, start, 90, 12, 0);
    const b = run(d, a.end, 270, 3, a.t);
    expect(b.events.map((e) => e.kind)).toContain('reversed');
  });

  it('ignores a quick glance to the side', () => {
    const d = new MotionDetector();
    const a = run(d, start, 90, 12, 0);
    const glance = run(d, a.end, 180, 0.6, a.t); // 0.6 s look
    const back = run(d, glance.end, 90, 3, glance.t);
    expect([...glance.events, ...back.events].filter((e) => e.kind === 'turned' || e.kind === 'reversed')).toHaveLength(0);
  });

  it('notices stopping', () => {
    const d = new MotionDetector();
    const a = run(d, start, 90, 12, 0);
    const b = run(d, a.end, 90, 6, a.t, 0);
    expect(b.events.map((e) => e.kind)).toContain('stopped');
  });

  it('says which place you are now walking towards', () => {
    const d = new MotionDetector();
    // Stand west of the cathedral, walk west first, then turn to face it (east).
    const cathedral = locations.find((l) => l.id === 'kaiserdom')!;
    const p0 = offset(cathedral, 150, 270);
    const a = run(d, p0, 270, 10, 0);
    const b = run(d, a.end, 90, 3, a.t);
    const turn = b.events.find((e) => e.kind === 'reversed');
    expect(turn?.towards).toBe(cathedral.name);
  });
});
