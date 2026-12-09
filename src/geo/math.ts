export interface LatLng {
  lat: number;
  lng: number;
}

const R = 6_371_000; // Earth radius in meters
const toRad = (d: number) => (d * Math.PI) / 180;
const toDeg = (r: number) => (r * 180) / Math.PI;

/** Great-circle distance in meters. */
export function distanceMeters(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from a to b, degrees clockwise from true north, 0..360. */
export function bearingDegrees(a: LatLng, b: LatLng): number {
  const φ1 = toRad(a.lat);
  const φ2 = toRad(b.lat);
  const Δλ = toRad(b.lng - a.lng);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return normalize(toDeg(Math.atan2(y, x)));
}

/** Moves a point by a distance along a bearing. Used by the simulator. */
export function offset(p: LatLng, meters: number, bearing: number): LatLng {
  const δ = meters / R;
  const θ = toRad(bearing);
  const φ1 = toRad(p.lat);
  const λ1 = toRad(p.lng);
  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
  return { lat: toDeg(φ2), lng: toDeg(λ2) };
}

export function normalize(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** Signed smallest difference target - from, in -180..180. Positive = target is to the right. */
export function angleDiff(from: number, target: number): number {
  return normalize(target - from + 180) - 180;
}

/** "ahead", "on your right", "behind you", "on your left" relative to where the user faces. */
export function relativeDirection(facing: number, bearingToPlace: number): 'ahead' | 'right' | 'behind' | 'left' {
  const d = angleDiff(facing, bearingToPlace);
  if (Math.abs(d) <= 45) return 'ahead';
  if (Math.abs(d) >= 135) return 'behind';
  return d > 0 ? 'right' : 'left';
}

export function compassName(deg: number): string {
  const names = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  return names[Math.round(normalize(deg) / 45) % 8];
}
