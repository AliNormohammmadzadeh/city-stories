import type { LatLng } from '../geo/math';

/** Local flat-earth frame in metres around an origin: x = east, y = north. Accurate to cm over a few km. */
export class LocalFrame {
  private readonly mPerDegLat: number;
  private readonly mPerDegLng: number;
  constructor(readonly origin: LatLng) {
    const φ = (origin.lat * Math.PI) / 180;
    this.mPerDegLat = 111_132.92 - 559.82 * Math.cos(2 * φ) + 1.175 * Math.cos(4 * φ);
    this.mPerDegLng = 111_412.84 * Math.cos(φ) - 93.5 * Math.cos(3 * φ);
  }
  toXY(p: LatLng): [number, number] {
    return [(p.lng - this.origin.lng) * this.mPerDegLng, (p.lat - this.origin.lat) * this.mPerDegLat];
  }
  toLatLng(x: number, y: number): LatLng {
    return { lat: this.origin.lat + y / this.mPerDegLat, lng: this.origin.lng + x / this.mPerDegLng };
  }
}
