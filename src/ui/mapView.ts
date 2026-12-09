import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { WalkerState } from '../geo/types';
import type { MarkedLocation } from '../locations/types';

/** Leaflet map with the marked places, their trigger circles, the walker and their trail. */
export class MapView {
  readonly map: L.Map;
  private walker: L.Marker | null = null;
  private trail: L.Polyline;
  private circles = new Map<string, L.Circle>();
  private follow = true;

  constructor(el: HTMLElement) {
    this.map = L.map(el, { zoomControl: false }).setView([0, 0], 2);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(this.map);
    this.trail = L.polyline([], { color: '#2563eb', weight: 4, opacity: 0.6 }).addTo(this.map);
    this.map.on('dragstart', () => (this.follow = false));
  }

  showLocations(locations: MarkedLocation[]): void {
    for (const loc of locations) {
      const circle = L.circle([loc.lat, loc.lng], {
        radius: loc.radiusMeters,
        color: '#f59e0b',
        fillOpacity: 0.12,
        weight: 2,
      }).addTo(this.map);
      const label = loc.order !== undefined ? `${loc.order}. ${loc.name}` : loc.name;
      L.marker([loc.lat, loc.lng], {
        icon: L.divIcon({ className: 'place-pin', html: `<span>${loc.order ?? '★'}</span>`, iconSize: [26, 26] }),
      })
        .bindTooltip(label, { permanent: true, direction: 'right', offset: [12, 0], className: 'place-label' })
        .addTo(this.map);
      this.circles.set(loc.id, circle);
    }
    const route = locations.filter((l) => l.order !== undefined).sort((a, b) => a.order! - b.order!);
    if (route.length > 1) {
      L.polyline(route.map((l) => [l.lat, l.lng] as [number, number]), {
        color: '#f59e0b',
        weight: 2,
        dashArray: '6 8',
        opacity: 0.8,
      }).addTo(this.map);
    }
    if (locations.length) {
      this.map.fitBounds(L.latLngBounds(locations.map((l) => [l.lat, l.lng] as [number, number])).pad(0.3));
    }
  }

  markVisited(id: string): void {
    this.circles.get(id)?.setStyle({ color: '#10b981' });
  }

  setActive(id: string | null): void {
    for (const [cid, c] of this.circles) c.setStyle({ fillOpacity: cid === id ? 0.35 : 0.12 });
  }

  updateWalker(s: WalkerState): void {
    if (!s.position) return;
    const ll: L.LatLngExpression = [s.position.lat, s.position.lng];
    const facing = s.heading ?? s.course;
    const html = `<div class="walker"><div class="cone" style="transform: rotate(${facing ?? 0}deg); opacity: ${
      facing === null ? 0 : 1
    }"></div><div class="dot"></div></div>`;
    if (!this.walker) {
      this.walker = L.marker(ll, { icon: L.divIcon({ className: '', html, iconSize: [60, 60] }), zIndexOffset: 1000 }).addTo(this.map);
      this.map.setView(ll, 17);
    } else {
      this.walker.setLatLng(ll);
      this.walker.setIcon(L.divIcon({ className: '', html, iconSize: [60, 60] }));
    }
    const pts = this.trail.getLatLngs() as L.LatLng[];
    const last = pts[pts.length - 1];
    if (!last || last.distanceTo(ll as L.LatLngTuple) > 2) this.trail.addLatLng(ll);
    if (this.follow) this.map.panTo(ll, { animate: true });
  }

  recenter(): void {
    this.follow = true;
  }
}
