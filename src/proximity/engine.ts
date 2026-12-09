import { bearingDegrees, distanceMeters, type LatLng } from '../geo/math';
import type { MarkedLocation } from '../locations/types';

export interface NearbyLocation {
  location: MarkedLocation;
  distance: number;
  /** Bearing from the walker to the place, degrees from north. */
  bearing: number;
}

export interface ProximityOptions {
  /** After leaving, a place can trigger again only after this long. */
  cooldownMs: number;
  /** Walker must go this many times the radius away before a place counts as "left". */
  exitFactor: number;
  /** GPS fixes worse than this are ignored for triggering. */
  maxAccuracyMeters: number;
}

const DEFAULTS: ProximityOptions = {
  cooldownMs: 10 * 60_000,
  exitFactor: 1.5,
  maxAccuracyMeters: 50,
};

/**
 * Decides when the walker "arrives" at a marked location.
 * Uses hysteresis (enter at radius, leave at radius * exitFactor) so GPS
 * jitter at the edge does not retrigger, plus a cooldown per place.
 */
export class ProximityEngine {
  private inside = new Set<string>();
  private lastTriggered = new Map<string, number>();
  private opts: ProximityOptions;

  constructor(private locations: MarkedLocation[], opts: Partial<ProximityOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  setLocations(locations: MarkedLocation[]): void {
    this.locations = locations;
    this.inside.clear();
  }

  /** All places sorted by distance. */
  nearby(p: LatLng): NearbyLocation[] {
    return this.locations
      .map((location) => ({ location, distance: distanceMeters(p, location), bearing: bearingDegrees(p, location) }))
      .sort((a, b) => a.distance - b.distance);
  }

  /** Returns places newly entered on this update, nearest first. */
  update(p: LatLng, accuracy: number | null, now = Date.now()): NearbyLocation[] {
    const entered: NearbyLocation[] = [];
    const reliable = accuracy === null || accuracy <= this.opts.maxAccuracyMeters;
    for (const n of this.nearby(p)) {
      const id = n.location.id;
      const r = n.location.radiusMeters;
      if (this.inside.has(id)) {
        if (n.distance > r * this.opts.exitFactor) this.inside.delete(id);
        continue;
      }
      if (!reliable || n.distance > r) continue;
      this.inside.add(id);
      const last = this.lastTriggered.get(id);
      if (last !== undefined && now - last < this.opts.cooldownMs) continue;
      this.lastTriggered.set(id, now);
      entered.push(n);
    }
    return entered;
  }

  isInside(id: string): boolean {
    return this.inside.has(id);
  }

  reset(): void {
    this.inside.clear();
    this.lastTriggered.clear();
  }
}
