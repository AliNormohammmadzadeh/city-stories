import type * as GeoJSON from 'geojson';
import { offset, type LatLng } from './math';

/** GeoJSON polygon approximating a circle on the ground (for trigger zones and the accuracy halo). */
export function circlePolygon(center: LatLng, radiusMeters: number, steps = 48): GeoJSON.Polygon {
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const p = offset(center, radiusMeters, (i / steps) * 360);
    ring.push([p.lng, p.lat]);
  }
  return { type: 'Polygon', coordinates: [ring] };
}
