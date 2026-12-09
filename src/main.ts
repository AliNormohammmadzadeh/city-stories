import './style.css';
import { compassName, offset } from './geo/math';
import { LiveWalkerSource } from './geo/liveSource';
import { emptyState, type WalkerSource, type WalkerState } from './geo/types';
import { loadLocations } from './locations/loader';
import type { MarkedLocation } from './locations/types';
import { ProximityEngine } from './proximity/engine';
import { SimWalkerSource } from './sim/simSource';
import { Narrator } from './speech/narrator';
import { createStoryGenerator } from './story';
import { StoryPlayer } from './story/player';
import { MapView } from './ui/mapView';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let locations: MarkedLocation[] = [];
let walker: WalkerState = emptyState();
const mapView = new MapView($('map'));
const narrator = new Narrator('en-US');
const proximity = new ProximityEngine([]);

const player = new StoryPlayer(
  createStoryGenerator(),
  narrator,
  () => locations,
  () => walker,
  (id) => proximity.isInside(id),
  {
    onStart(loc) {
      $('story-panel').classList.remove('hidden');
      $('story-title').textContent = loc.name;
      $('story-text').textContent = '';
      mapView.setActive(loc.id);
    },
    onText(text) {
      $('story-text').textContent += (($('story-text').textContent ? ' ' : '') + text);
    },
    onEnd(loc) {
      mapView.setActive(null);
      mapView.markVisited(loc.id);
    },
  },
);

function onWalker(s: WalkerState): void {
  walker = s;
  mapView.updateWalker(s);
  renderHud(s);
  if (!s.position) return;
  for (const entered of proximity.update(s.position, s.accuracy)) player.enqueue(entered);
}

function renderHud(s: WalkerState): void {
  const deg = (v: number | null) => (v === null ? '–' : `${Math.round(v)}° ${compassName(v)}`);
  $('hud-heading').textContent = deg(s.heading);
  $('hud-course').textContent = deg(s.course);
  $('hud-speed').textContent = s.speed === null ? '–' : `${(s.speed * 3.6).toFixed(1)} km/h`;
  $('hud-accuracy').textContent = s.accuracy === null ? '–' : `±${Math.round(s.accuracy)} m`;
  if (s.position) {
    const n = proximity.nearby(s.position)[0];
    $('hud-nearest').textContent = n ? `${n.location.name} · ${Math.round(n.distance)} m` : '–';
  }
}

async function begin(source: WalkerSource, simulated: boolean): Promise<void> {
  narrator.unlock(); // must happen inside the tap on iOS
  $('start-overlay').classList.add('hidden');
  $('hud').classList.remove('hidden');
  $('center-btn').classList.remove('hidden');
  if (simulated) $('sim-help').classList.remove('hidden');
  try {
    await source.start(onWalker);
  } catch (err) {
    alertBox(`${(err as Error).message} If this page is embedded or opened over plain HTTP, location is blocked: use the simulation instead.`);
  }
}

function alertBox(msg: string): void {
  $('story-panel').classList.remove('hidden');
  $('story-title').textContent = 'Something went wrong';
  $('story-text').textContent = msg;
}

$('start-btn').addEventListener('click', () => begin(new LiveWalkerSource(), false));

$('sim-btn').addEventListener('click', () => {
  // Start "anywhere": 150 m north of the first stop.
  const first = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
  const start = first ? offset(first, 150, 0) : { lat: 50.1109, lng: 8.6821 };
  const sim = new SimWalkerSource(start);
  sim.pauseWhile = () => player.busy;
  mapView.map.on('click', (e) => sim.walkTo({ lat: e.latlng.lat, lng: e.latlng.lng }));
  $('autowalk-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const route = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    sim.walkRoute(route.map((l) => ({ lat: l.lat, lng: l.lng })));
  });
  void begin(sim, true);
});

$('stop-btn').addEventListener('click', () => {
  player.stop();
  $('story-panel').classList.add('hidden');
});

$('center-btn').addEventListener('click', () => mapView.recenter());

loadLocations()
  .then((locs) => {
    locations = locs;
    proximity.setLocations(locs);
    mapView.showLocations(locs);
  })
  .catch((err) => alertBox(`Could not load locations: ${(err as Error).message}`));
