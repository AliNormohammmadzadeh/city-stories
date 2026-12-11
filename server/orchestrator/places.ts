/** Great-circle distance in metres. */
export function haversine(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** A real place from a map database. The LLM only ever writes about these. */
export interface RealPlace {
  id: string;
  name: string;
  lat: number;
  lng: number;
  category?: string;
  /** Short facts read straight from the map data (no AI). */
  facts: string[];
  source: 'osm' | 'google';
  distanceMeters?: number;
}

export interface NearbyQuery {
  lat: number;
  lng: number;
  radiusMeters: number;
  limit?: number;
}

export interface RouteLeg {
  fromId: string;
  toId: string;
  distanceMeters: number;
  durationSeconds: number;
  source: 'google' | 'estimate';
}

export interface PlacesProvider {
  id: 'osm' | 'google';
  nearby(q: NearbyQuery, signal?: AbortSignal): Promise<RealPlace[]>;
}

type Fetch = typeof fetch;

/** OpenStreetMap through the Overpass API. Free, no key. */
export class OsmPlaces implements PlacesProvider {
  readonly id = 'osm' as const;
  constructor(
    private fetchImpl: Fetch = fetch,
    private url = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter',
  ) {}

  async nearby(q: NearbyQuery, signal?: AbortSignal): Promise<RealPlace[]> {
    const around = `around:${Math.round(q.radiusMeters)},${q.lat},${q.lng}`;
    const query = `[out:json][timeout:25];
(
  nwr(${around})["name"]["tourism"~"^(attraction|museum|artwork|viewpoint|gallery)$"];
  nwr(${around})["name"]["historic"];
  nwr(${around})["name"]["amenity"="place_of_worship"];
);
out center tags 80;`;
    const res = await reach('OpenStreetMap (Overpass)', () =>
      this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'city-stories/0.1' },
        body: new URLSearchParams({ data: query }).toString(),
        signal,
      }),
    );
    if (!res.ok) throw new Error(`OpenStreetMap (Overpass) ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { elements?: OsmElement[] };
    const seen = new Set<string>();
    const out: RealPlace[] = [];
    for (const el of data.elements ?? []) {
      const lat = el.lat ?? el.center?.lat;
      const lng = el.lon ?? el.center?.lon;
      const name = el.tags?.['name:en'] ?? el.tags?.name;
      if (lat === undefined || lng === undefined || !name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        id: `osm:${el.type}/${el.id}`,
        name,
        lat,
        lng,
        category: osmCategory(el.tags ?? {}),
        facts: osmFacts(el.tags ?? {}),
        source: 'osm',
        distanceMeters: Math.round(haversine({ lat: q.lat, lng: q.lng }, { lat, lng })),
      });
    }
    return sortAndLimit(out, q.limit);
  }
}

interface OsmElement {
  type: string;
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

function osmCategory(t: Record<string, string>): string | undefined {
  if (t.amenity === 'place_of_worship') return t.building === 'cathedral' ? 'cathedral' : t.building === 'church' || t.religion === 'christian' ? 'church' : 'place of worship';
  if (t.tourism && t.tourism !== 'attraction') return t.tourism;
  if (t.historic && t.historic !== 'yes') return t.historic.replace(/_/g, ' ');
  return t.tourism ?? (t.historic ? 'historic site' : undefined);
}

function osmFacts(t: Record<string, string>): string[] {
  const f: string[] = [];
  if (t['description:en'] ?? t.description) f.push(t['description:en'] ?? t.description);
  if (t.start_date) f.push(`Built or founded: ${t.start_date}.`);
  if (t.architect) f.push(`Architect: ${t.architect}.`);
  if (t.denomination) f.push(`Denomination: ${t.denomination.replace(/_/g, ' ')}.`);
  if (t.heritage) f.push('Listed as a heritage monument.');
  if (t.wikipedia) f.push(`Wikipedia: ${t.wikipedia}.`);
  return f;
}

/** Google Places API (New), Nearby Search. Needs GOOGLE_MAPS_API_KEY. */
export class GooglePlaces implements PlacesProvider {
  readonly id = 'google' as const;
  constructor(
    private fetchImpl: Fetch = fetch,
    private key = process.env.GOOGLE_MAPS_API_KEY ?? '',
  ) {}

  async nearby(q: NearbyQuery, signal?: AbortSignal): Promise<RealPlace[]> {
    if (!this.key) throw new Error('No API key set for Google Places (GOOGLE_MAPS_API_KEY)');
    const res = await reach('Google Places', () => this.fetchImpl('https://places.googleapis.com/v1/places:searchNearby', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': this.key,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.location,places.primaryType,places.editorialSummary',
      },
      body: JSON.stringify({
        includedTypes: ['tourist_attraction', 'historical_landmark', 'museum', 'church', 'monument', 'art_gallery'],
        maxResultCount: Math.min(q.limit ?? 20, 20),
        rankPreference: 'DISTANCE',
        locationRestriction: { circle: { center: { latitude: q.lat, longitude: q.lng }, radius: q.radiusMeters } },
      }),
      signal,
    }));
    if (!res.ok) throw new Error(`Google Places ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()) as { places?: GooglePlace[] };
    const out: RealPlace[] = (data.places ?? [])
      .filter((p) => p.location && p.displayName?.text)
      .map((p) => ({
        id: `google:${p.id}`,
        name: p.displayName!.text,
        lat: p.location!.latitude,
        lng: p.location!.longitude,
        category: p.primaryType?.replace(/_/g, ' '),
        facts: p.editorialSummary?.text ? [p.editorialSummary.text] : [],
        source: 'google' as const,
        distanceMeters: Math.round(haversine({ lat: q.lat, lng: q.lng }, { lat: p.location!.latitude, lng: p.location!.longitude })),
      }));
    return sortAndLimit(out, q.limit);
  }
}

interface GooglePlace {
  id: string;
  displayName?: { text: string };
  location?: { latitude: number; longitude: number };
  primaryType?: string;
  editorialSummary?: { text: string };
}

/** Network failures get a message that says which service could not be reached. */
async function reach(service: string, call: () => Promise<Response>): Promise<Response> {
  try {
    return await call();
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`${service} could not be reached: ${cause?.code ?? cause?.message ?? (err as Error).message}`);
  }
}

function sortAndLimit(list: RealPlace[], limit = 30): RealPlace[] {
  return list.sort((a, b) => (a.distanceMeters ?? 0) - (b.distanceMeters ?? 0)).slice(0, limit);
}

/** Walking legs between stops: Google Routes when configured, else straight line × 1.3 at 1.3 m/s. */
export class Routes {
  constructor(
    private mode: 'google' | 'estimate',
    private fetchImpl: Fetch = fetch,
    private key = process.env.GOOGLE_MAPS_API_KEY ?? '',
  ) {}

  async legs(stops: RealPlace[], signal?: AbortSignal): Promise<RouteLeg[]> {
    const out: RouteLeg[] = [];
    for (let i = 1; i < stops.length; i++) out.push(await this.leg(stops[i - 1], stops[i], signal));
    return out;
  }

  private async leg(a: RealPlace, b: RealPlace, signal?: AbortSignal): Promise<RouteLeg> {
    if (this.mode === 'google' && this.key) {
      try {
        const res = await this.fetchImpl('https://routes.googleapis.com/directions/v2:computeRoutes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.key, 'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration' },
          body: JSON.stringify({
            origin: { location: { latLng: { latitude: a.lat, longitude: a.lng } } },
            destination: { location: { latLng: { latitude: b.lat, longitude: b.lng } } },
            travelMode: 'WALK',
          }),
          signal,
        });
        if (res.ok) {
          const r = ((await res.json()) as { routes?: { distanceMeters?: number; duration?: string }[] }).routes?.[0];
          if (r?.distanceMeters !== undefined) {
            return { fromId: a.id, toId: b.id, distanceMeters: r.distanceMeters, durationSeconds: parseInt(r.duration ?? '0', 10), source: 'google' };
          }
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }
    const d = haversine(a, b) * 1.3;
    return { fromId: a.id, toId: b.id, distanceMeters: Math.round(d), durationSeconds: Math.round(d / 1.3), source: 'estimate' };
  }
}
