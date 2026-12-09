import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { offset } from '../src/geo/math';
import { parseLocations } from '../src/locations/loader';
import { ProximityEngine } from '../src/proximity/engine';

const locations = parseLocations(JSON.parse(readFileSync('public/locations.json', 'utf8')));
const byId = (id: string) => locations.find((l) => l.id === id)!;

describe('locations.json', () => {
  it('loads the 8 Frankfurt stops in order', () => {
    expect(locations).toHaveLength(8);
    expect(locations.map((l) => l.order)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const l of locations) expect(l.facts.length).toBeGreaterThan(0);
  });

  it('rejects bad data with a readable message', () => {
    expect(() => parseLocations({ locations: [{ name: 'X', lat: 200, lng: 0 }] })).toThrow(/lat/);
  });
});

describe('ProximityEngine', () => {
  const roemer = byId('roemerberg');

  it('triggers once on entering, not again on GPS jitter at the edge', () => {
    const engine = new ProximityEngine(locations);
    expect(engine.update(offset(roemer, 100, 0), 5, 0)).toHaveLength(0);
    const hit = engine.update(offset(roemer, 10, 0), 5, 1000);
    expect(hit.map((h) => h.location.id)).toEqual(['roemerberg']);
    // jitter just outside the radius, still inside exit zone
    expect(engine.update(offset(roemer, roemer.radiusMeters + 5, 0), 5, 2000)).toHaveLength(0);
    expect(engine.update(offset(roemer, 10, 0), 5, 3000)).toHaveLength(0);
  });

  it('respects the cooldown after leaving and coming back', () => {
    const engine = new ProximityEngine(locations, { cooldownMs: 60_000 });
    engine.update(roemer, 5, 0);
    engine.update(offset(roemer, 200, 0), 5, 10_000);
    expect(engine.update(roemer, 5, 20_000)).toHaveLength(0);
    engine.update(offset(roemer, 200, 0), 5, 30_000);
    expect(engine.update(roemer, 5, 100_000)).toHaveLength(1);
  });

  it('ignores very inaccurate fixes', () => {
    const engine = new ProximityEngine(locations);
    expect(engine.update(roemer, 120, 0)).toHaveLength(0);
  });
});
