import type * as GeoJSON from 'geojson';
import maplibregl, { type GeoJSONSource, type Map as MlMap } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { circlePolygon } from '../geo/circle';
import { angleDiff, distanceMeters, normalize, type LatLng } from '../geo/math';
import type { WalkerState } from '../geo/types';
import type { MarkedLocation } from '../locations/types';
import { needsWorkerPolyfills } from '../polyfills';
import { OFFLINE_STYLE, applyCityTheme, BASE_STYLE_URL, palette } from './mapStyle';

export type CameraMode = 'heading' | 'north' | 'free';

type StopState = 'upcoming' | 'next' | 'active' | 'visited';

/**
 * MapLibre map for walking: vector base map restyled for the old town, 3D
 * buildings, numbered stops with trigger zones, the route, your trail, an
 * accuracy halo and a view cone. The camera follows smoothly and can turn
 * with your heading so "up" is where you are looking.
 */
export class MapView {
  readonly map: MlMap;
  private ready: Promise<void>;
  private walkerMarker: maplibregl.Marker | null = null;
  private walkerEl: HTMLElement;
  private stopMarkers = new Map<string, { marker: maplibregl.Marker; el: HTMLElement }>();
  private stopState = new Map<string, StopState>();
  private locations: MarkedLocation[] = [];
  private trail: [number, number][] = [];
  private mode: CameraMode = 'heading';
  private target: { center: LatLng; bearing: number } | null = null;
  private onModeChange: (m: CameraMode) => void = () => {};
  private onMapClick: ((p: LatLng) => void) | null = null;
  /** True when the street map couldn't load and a plain background is shown. */
  offline = false;
  /** Last data per overlay source, restored after a style swap. */
  private sourceData: Record<string, GeoJSON.GeoJSON> = {};

  private setSourceData(id: string, data: GeoJSON.GeoJSON): void {
    this.sourceData[id] = data;
    (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
  }

  constructor(el: HTMLElement) {
    // MapLibre parses tiles in web workers, which don't see our page polyfills.
    if (needsWorkerPolyfills) void maplibregl.importScriptInWorkers(new URL('worker-polyfills.js', location.href).href);
    this.map = new maplibregl.Map({
      container: el,
      style: BASE_STYLE_URL,
      center: [8.6828, 50.1105],
      zoom: 15.5,
      pitch: 0,
      attributionControl: { compact: true },
      // Keep rendering smooth on phones.
      fadeDuration: 0,
    });
    this.walkerEl = document.createElement('div');
    this.walkerEl.className = 'walker';
    this.walkerEl.innerHTML = '<div class="cone"></div><div class="pulse"></div><div class="dot"></div>';

    // Runs for the first style and again whenever the style is swapped (offline ↔ street map).
    this.map.on('style.load', () => {
      applyCityTheme(this.map);
      if (!this.map.getSource('route')) this.addOverlayLayers();
      for (const [id, data] of Object.entries(this.sourceData)) (this.map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
    });
    this.ready = new Promise((resolve) => this.map.once('load', () => resolve()));

    // No tiles (offline, blocked)? Fall back to a plain background so the route,
    // stops and walker still show and the app keeps working.
    let fellBack = false;
    const fallback = () => {
      if (fellBack || this.map.loaded()) return;
      fellBack = true;
      this.offline = true;
      console.warn('Map tiles unreachable, using the offline map');
      this.map.setStyle(OFFLINE_STYLE);
      // Keep trying: bring the street map back as soon as the connection returns.
      const retry = window.setInterval(async () => {
        try {
          const res = await fetch(BASE_STYLE_URL, { cache: 'no-store' });
          if (!res.ok) return;
          window.clearInterval(retry);
          this.offline = false;
          fellBack = false;
          this.map.setStyle(BASE_STYLE_URL);
        } catch {
          /* still offline */
        }
      }, 30_000);
    };
    this.map.on('error', (e) => {
      const msg = String((e as { error?: Error }).error?.message ?? '');
      // Only the base style itself failing means "no map"; a missing tile now and then is normal.
      if (/styles\/positron/.test(msg)) fallback();
    });

    // Any manual gesture releases the camera.
    const release = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent && this.mode !== 'free') this.setMode('free');
    };
    this.map.on('dragstart', release);
    this.map.on('rotatestart', release);
    this.map.on('pitchstart', release);
    this.map.on('click', (e) => this.onMapClick?.({ lat: e.lngLat.lat, lng: e.lngLat.lng }));

    const loop = () => {
      this.stepCamera();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  onClick(cb: (p: LatLng) => void): void {
    this.onMapClick = cb;
  }

  onCameraModeChange(cb: (m: CameraMode) => void): void {
    this.onModeChange = cb;
  }

  get cameraMode(): CameraMode {
    return this.mode;
  }

  setMode(mode: CameraMode): void {
    this.mode = mode;
    const center = this.target ? ([this.target.center.lng, this.target.center.lat] as [number, number]) : undefined;
    if (mode === 'heading') this.map.easeTo({ center, pitch: 45, zoom: 16.9, padding: this.followPadding(), duration: 700 });
    if (mode === 'north') this.map.easeTo({ center, pitch: 0, bearing: 0, zoom: 16.4, padding: this.followPadding(), duration: 700 });
    this.onModeChange(mode);
  }

  /** Cycles follow-heading → follow-north → follow-heading. From free, returns to heading. */
  cycleMode(): void {
    this.setMode(this.mode === 'heading' ? 'north' : 'heading');
  }

  async showLocations(locations: MarkedLocation[]): Promise<void> {
    this.locations = locations;
    await this.ready;
    const route = locations.filter((l) => l.order !== undefined).sort((a, b) => a.order! - b.order!);
    this.setSourceData('route', {
      type: 'Feature',
      properties: {},
      geometry: { type: 'LineString', coordinates: route.map((l) => [l.lng, l.lat]) },
    });
    for (const loc of locations) {
      const el = document.createElement('div');
      el.className = 'stop';
      el.innerHTML = `<div class="stop-pin"><span></span></div><div class="stop-name"></div>`;
      el.querySelector('span')!.textContent = loc.order !== undefined ? String(loc.order) : '★';
      el.querySelector('.stop-name')!.textContent = shortName(loc.name);
      const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([loc.lng, loc.lat]).addTo(this.map);
      this.stopMarkers.set(loc.id, { marker, el });
      this.stopState.set(loc.id, 'upcoming');
    }
    this.renderZones();
    const b = new maplibregl.LngLatBounds();
    locations.forEach((l) => b.extend([l.lng, l.lat]));
    if (locations.length) this.map.fitBounds(b, { padding: 80, duration: 0 });
  }

  setStopState(id: string, state: StopState): void {
    // Only one "next" and one "active" at a time.
    if (state === 'next' || state === 'active') {
      for (const [k, v] of this.stopState) if (v === state && k !== id) this.stopState.set(k, 'upcoming');
    }
    if (this.stopState.get(id) === 'visited' && state === 'next') return;
    this.stopState.set(id, state);
    for (const [k, { el }] of this.stopMarkers) el.dataset.state = this.stopState.get(k) ?? 'upcoming';
    this.renderZones();
  }

  stateOf(id: string): StopState {
    return this.stopState.get(id) ?? 'upcoming';
  }

  updateWalker(s: WalkerState): void {
    if (!s.position) return;
    const p = s.position;
    const facing = s.heading ?? s.course;
    if (!this.walkerMarker) {
      this.walkerMarker = new maplibregl.Marker({ element: this.walkerEl, rotationAlignment: 'map', pitchAlignment: 'map' })
        .setLngLat([p.lng, p.lat])
        .addTo(this.map);
      this.target = { center: p, bearing: facing ?? 0 };
      this.setMode(this.mode);
    } else {
      this.walkerMarker.setLngLat([p.lng, p.lat]);
    }
    this.walkerEl.classList.toggle('no-heading', facing === null);
    if (facing !== null) this.walkerMarker.setRotation(facing);
    this.target = { center: p, bearing: facing ?? this.target?.bearing ?? 0 };

    if (!this.map.isStyleLoaded()) return;
    if (s.accuracy !== null) {
      this.setSourceData('accuracy', {
        type: 'Feature',
        properties: {},
        geometry: circlePolygon(p, Math.max(3, s.accuracy)),
      });
    }
    const last = this.trail[this.trail.length - 1];
    if (!last || distanceMeters({ lng: last[0], lat: last[1] }, p) > 2) {
      this.trail.push([p.lng, p.lat]);
      this.setSourceData('trail', {
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: this.trail },
      });
    }
  }

  /** Smoothly moves the camera toward the walker every frame (no jumps when GPS or compass update). */
  private stepCamera(): void {
    if (!this.target || this.mode === 'free' || this.map.isMoving()) return;
    const c = this.map.getCenter();
    const t = this.target;
    const k = 0.12;
    const lat = c.lat + (t.center.lat - c.lat) * k;
    const lng = c.lng + (t.center.lng - c.lng) * k;
    let bearing = this.map.getBearing();
    if (this.mode === 'heading') bearing = normalize(bearing + angleDiff(bearing, t.bearing) * k);
    if (Math.abs(lat - c.lat) < 1e-8 && Math.abs(lng - c.lng) < 1e-8 && Math.abs(bearing - this.map.getBearing()) < 0.05) return;
    this.map.jumpTo({ center: [lng, lat], bearing, padding: this.followPadding() });
  }

  /** Screen space covered by floating UI (top card, bottom sheet), so the walker stays visible. */
  private obstructed = { top: 0, bottom: 0 };
  setObstructed(top: number, bottom: number): void {
    this.obstructed = { top, bottom };
  }

  private followPadding(): maplibregl.PaddingOptions {
    const h = this.map.getContainer().clientHeight;
    const top = this.obstructed.top;
    const bottom = this.obstructed.bottom;
    // When the map turns with you, sit the walker low in the visible area so you see more ahead.
    const extra = this.mode === 'heading' ? Math.max(0, (h - top - bottom) * 0.3) : 0;
    return { top: top + extra, bottom, left: 0, right: 0 };
  }

  private addOverlayLayers(): void {
    const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
    this.map.addSource('zones', { type: 'geojson', data: empty });
    this.map.addSource('route', { type: 'geojson', data: empty });
    this.map.addSource('trail', { type: 'geojson', data: empty });
    this.map.addSource('accuracy', { type: 'geojson', data: empty });

    const stateColor = ['match', ['get', 'state'], 'active', palette.accent, 'next', palette.accent, 'visited', palette.visited, palette.accent];
    this.map.addLayer({
      id: 'zones-fill',
      type: 'fill',
      source: 'zones',
      paint: {
        'fill-color': stateColor as never,
        'fill-opacity': ['match', ['get', 'state'], 'active', 0.28, 'next', 0.16, 'visited', 0.08, 0.1],
      },
    });
    this.map.addLayer({
      id: 'zones-line',
      type: 'line',
      source: 'zones',
      paint: {
        'line-color': stateColor as never,
        'line-width': ['match', ['get', 'state'], 'active', 2.5, 'next', 2, 1],
        'line-opacity': 0.7,
      },
    });
    this.map.addLayer({
      id: 'route',
      type: 'line',
      source: 'route',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': palette.accent, 'line-width': 3, 'line-opacity': 0.55, 'line-dasharray': [0.1, 2] },
    });
    this.map.addLayer({
      id: 'trail',
      type: 'line',
      source: 'trail',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': palette.walker, 'line-width': 4, 'line-opacity': 0.55 },
    });
    this.map.addLayer({
      id: 'accuracy',
      type: 'fill',
      source: 'accuracy',
      paint: { 'fill-color': palette.walker, 'fill-opacity': 0.1 },
    });
  }

  private renderZones(): void {
    this.setSourceData('zones', {
      type: 'FeatureCollection',
      features: this.locations.map((l) => ({
        type: 'Feature',
        properties: { id: l.id, state: this.stopState.get(l.id) ?? 'upcoming' },
        geometry: circlePolygon(l, l.radiusMeters),
      })),
    });
  }
}

/** "St. Paul's Church (Paulskirche)" → "St. Paul's Church" for compact map labels. */
function shortName(name: string): string {
  return name.replace(/\s*\(.*\)\s*$/, '');
}
