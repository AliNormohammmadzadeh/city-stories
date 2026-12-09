import { describe, expect, it } from 'vitest';
import { angleDiff, bearingDegrees, distanceMeters, offset, relativeDirection } from '../src/geo/math';

const roemer = { lat: 50.110581, lng: 8.681806 };
const nikolai = { lat: 50.109957, lng: 8.682375 };

describe('geo math', () => {
  it('measures distance between two Altstadt stops', () => {
    expect(distanceMeters(roemer, nikolai)).toBeGreaterThan(75);
    expect(distanceMeters(roemer, nikolai)).toBeLessThan(85);
  });

  it('computes bearings', () => {
    expect(bearingDegrees(roemer, offset(roemer, 100, 0))).toBeCloseTo(0, 0);
    expect(bearingDegrees(roemer, offset(roemer, 100, 90))).toBeCloseTo(90, 0);
    expect(distanceMeters(roemer, offset(roemer, 100, 200))).toBeCloseTo(100, 0);
  });

  it('works out where a place is relative to the walker', () => {
    expect(angleDiff(350, 10)).toBe(20);
    expect(relativeDirection(0, 10)).toBe('ahead');
    expect(relativeDirection(0, 90)).toBe('right');
    expect(relativeDirection(0, 270)).toBe('left');
    expect(relativeDirection(90, 260)).toBe('behind');
  });
});
