import type { PlaceDetails } from '../../shared/types';
import type { MarkedLocation } from './types';

const DEFAULT_RADIUS = 60;

/** Validates raw JSON and returns clean locations. Throws with a readable message on bad data. */
export function parseLocations(raw: unknown): MarkedLocation[] {
  const list = Array.isArray(raw) ? raw : (raw as { locations?: unknown })?.locations;
  if (!Array.isArray(list)) throw new Error('locations.json must contain a "locations" array');

  const seen = new Set<string>();
  return list.map((item, i) => {
    const o = item as Record<string, unknown>;
    const where = `location #${i + 1}${o?.name ? ` (${String(o.name)})` : ''}`;
    if (typeof o?.name !== 'string' || !o.name.trim()) throw new Error(`${where}: "name" is required`);
    const lat = Number(o.lat);
    const lng = Number(o.lng);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error(`${where}: "lat" is invalid`);
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) throw new Error(`${where}: "lng" is invalid`);
    const id = typeof o.id === 'string' && o.id ? o.id : slugify(o.name);
    if (seen.has(id)) throw new Error(`${where}: duplicate id "${id}"`);
    seen.add(id);
    const radius = o.radiusMeters === undefined ? DEFAULT_RADIUS : Number(o.radiusMeters);
    if (!Number.isFinite(radius) || radius <= 0) throw new Error(`${where}: "radiusMeters" must be a positive number`);
    return {
      id,
      name: o.name.trim(),
      lat,
      lng,
      radiusMeters: radius,
      order: typeof o.order === 'number' ? o.order : undefined,
      category: typeof o.category === 'string' ? o.category : undefined,
      character: typeof o.character === 'string' ? o.character : undefined,
      facts: Array.isArray(o.facts) ? o.facts.filter((f): f is string => typeof f === 'string') : [],
      sources: strings(o.sources),
      tags: Array.isArray(o.tags) ? o.tags.filter((t): t is string => typeof t === 'string') : undefined,
      details: parseDetails(o.details),
    };
  });
}

/** Loads the route file: an optional city name plus the locations. */
export async function loadRoute(url = `${import.meta.env.BASE_URL}locations.json`): Promise<{ city?: string; locations: MarkedLocation[] }> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  const raw = await res.json();
  return { city: typeof raw?.city === 'string' ? raw.city : undefined, locations: parseLocations(raw) };
}

export async function loadLocations(url = `${import.meta.env.BASE_URL}locations.json`): Promise<MarkedLocation[]> {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Could not load ${url} (${res.status})`);
  return parseLocations(await res.json());
}

/** Keeps only well-formed detail fields; anything odd is dropped rather than failing the whole route. */
export function parseDetails(v: unknown): PlaceDetails | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const d: PlaceDetails = {};
  if (typeof o.summary === 'string') d.summary = o.summary;
  if (Array.isArray(o.timeline)) {
    d.timeline = o.timeline
      .filter((e): e is { year: unknown; event: unknown } => !!e && typeof e === 'object')
      .filter((e) => typeof e.event === 'string')
      .map((e) => ({ year: String(e.year ?? ''), event: e.event as string }));
  }
  for (const k of ['architecture', 'people', 'stories', 'highlights', 'lookFor'] as const) {
    const list = strings(o[k]);
    if (list?.length) d[k] = list;
  }
  if (o.practical && typeof o.practical === 'object') {
    const p = o.practical as Record<string, unknown>;
    d.practical = {
      visitMinutes: typeof p.visitMinutes === 'number' ? p.visitMinutes : undefined,
      notes: typeof p.notes === 'string' ? p.notes : undefined,
    };
  }
  if (typeof o.sourceNotes === 'string') d.sourceNotes = o.sourceNotes;
  return Object.keys(d).length ? d : undefined;
}

function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
