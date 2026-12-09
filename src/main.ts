import './style.css';
import { angleDiff, compassName, offset, relativeDirection } from './geo/math';
import { LiveWalkerSource } from './geo/liveSource';
import { emptyState, type WalkerSource, type WalkerState } from './geo/types';
import { loadLocations } from './locations/loader';
import type { MarkedLocation } from './locations/types';
import { ProximityEngine } from './proximity/engine';
import { SimWalkerSource } from './sim/simSource';
import { Narrator } from './speech/narrator';
import { createStoryGenerator } from './story';
import { StoryPlayer, type PlayerStatus } from './story/player';
import { MapView, type CameraMode } from './ui/mapView';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let locations: MarkedLocation[] = [];
let walker: WalkerState = emptyState();
let activeId: string | null = null;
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
      activeId = loc.id;
      $('sheet').classList.add('playing');
      $('story-badge').textContent = loc.order !== undefined ? String(loc.order) : '★';
      $('story-title').textContent = loc.name;
      $('story-text').replaceChildren();
      mapView.setStopState(loc.id, 'active');
      renderProgress();
    },
    onProgress(sentences, speaking) {
      const box = $('story-text');
      sentences.forEach((text, i) => {
        let el = box.children[i] as HTMLElement | undefined;
        if (!el) {
          el = document.createElement('span');
          box.appendChild(el);
        }
        if (el.textContent !== text + ' ') el.textContent = text + ' ';
        el.className = i < speaking ? 'said' : i === speaking ? 'now' : 'later';
      });
      box.querySelector('.now')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
    onStatus(status) {
      renderStatus(status);
    },
    onEnd(loc) {
      activeId = null;
      mapView.setStopState(loc.id, 'visited');
      $('sheet').classList.remove('playing');
      renderProgress();
      renderNext();
    },
  },
);

function renderStatus(status: PlayerStatus): void {
  $('sheet').dataset.status = status;
  $('story-status').textContent =
    { idle: '', generating: 'Preparing the story…', speaking: 'Now playing', paused: 'Paused' }[status];
  $('play-btn').setAttribute('aria-label', status === 'paused' ? 'Resume' : 'Pause');
}

function onWalker(s: WalkerState): void {
  walker = s;
  mapView.updateWalker(s);
  renderHud(s);
  if (!s.position) return;
  for (const entered of proximity.update(s.position, s.accuracy)) player.enqueue(entered);
  renderNext();
}

/** The stop to walk to next: lowest route order not yet heard (or the nearest unheard one). */
function nextStop(): MarkedLocation | null {
  const heard = new Set(player.visitedIds);
  const left = locations.filter((l) => !heard.has(l.id) && l.id !== activeId);
  if (!left.length) return null;
  const ordered = left.filter((l) => l.order !== undefined).sort((a, b) => a.order! - b.order!);
  if (ordered.length) return ordered[0];
  if (!walker.position) return left[0];
  return proximity.nearby(walker.position).find((n) => left.includes(n.location))?.location ?? null;
}

let lastNextId: string | null = null;
function renderNext(): void {
  const next = nextStop();
  if (next?.id !== lastNextId) {
    if (next) mapView.setStopState(next.id, 'next');
    lastNextId = next?.id ?? null;
  }
  if (!next) {
    $('next-label').textContent = 'Route complete';
    $('next-name').textContent = 'You heard every stop';
    $('next-meta').textContent = '';
    $('next-card').classList.add('done');
    return;
  }
  $('next-card').classList.remove('done');
  $('next-label').textContent = next.order !== undefined ? `Next stop · ${next.order} of ${locations.length}` : 'Nearest stop';
  $('next-name').textContent = next.name;
  if (!walker.position) return;
  const n = proximity.nearby(walker.position).find((x) => x.location.id === next.id)!;
  const facing = walker.heading ?? walker.course;
  const dist = n.distance < 1000 ? `${Math.round(n.distance / 5) * 5} m` : `${(n.distance / 1000).toFixed(1)} km`;
  const where =
    facing === null
      ? compassName(n.bearing)
      : { ahead: 'ahead', right: 'on your right', left: 'on your left', behind: 'behind you' }[relativeDirection(facing, n.bearing)];
  $('next-meta').textContent = `${dist} · ${where}`;
  // Arrow points to the stop relative to where you look (up = straight ahead).
  const rot = facing === null ? n.bearing : angleDiff(facing, n.bearing);
  $('next-arrow').style.transform = `rotate(${rot}deg)`;
  $('idle-hint').textContent = `Head to ${next.name}, ${dist} ${where === 'ahead' ? 'ahead' : where}.`;
}

function renderProgress(): void {
  const heard = new Set(player.visitedIds);
  const route = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  $('progress').replaceChildren(
    ...route.map((l) => {
      const d = document.createElement('span');
      d.className = l.id === activeId ? 'active' : heard.has(l.id) ? 'done' : '';
      d.title = l.name;
      return d;
    }),
  );
}

function renderHud(s: WalkerState): void {
  const deg = (v: number | null) => (v === null ? '–' : `${Math.round(v)}° ${compassName(v)}`);
  $('hud-heading').textContent = deg(s.heading);
  $('hud-course').textContent = deg(s.course);
  $('hud-speed').textContent = s.speed === null ? '–' : `${(s.speed * 3.6).toFixed(1)} km/h`;
  $('hud-accuracy').textContent = s.accuracy === null ? '–' : `±${Math.round(s.accuracy)} m`;
}

function renderCamera(m: CameraMode): void {
  $('camera-btn').dataset.mode = m;
  $('hud-camera').textContent = { heading: 'Turns with you', north: 'North up', free: 'Free' }[m];
}
mapView.onCameraModeChange(renderCamera);
mapView.map.on('rotate', () => {
  $('compass-icon').style.transform = `rotate(${-mapView.map.getBearing()}deg)`;
});

let toastTimer = 0;
function toast(msg: string): void {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), 3500);
}

async function begin(source: WalkerSource, simulated: boolean): Promise<void> {
  narrator.unlock(); // must happen inside the tap on iOS
  $('start-overlay').classList.add('hidden');
  for (const id of ['top', 'fabs', 'sheet']) $(id).classList.remove('hidden');
  if (simulated) $('sim-bar').classList.remove('hidden');
  renderProgress();
  renderCamera(mapView.cameraMode);
  try {
    await source.start(onWalker);
  } catch (err) {
    toast(`${(err as Error).message} Try the simulation instead.`);
  }
}

$('start-btn').addEventListener('click', () => begin(new LiveWalkerSource(), false));

$('sim-btn').addEventListener('click', () => {
  // Start "anywhere": 150 m north of the first stop.
  const first = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
  const start = first ? offset(first, 150, 0) : { lat: 50.1109, lng: 8.6821 };
  const sim = new SimWalkerSource(start);
  sim.pauseWhile = () => player.busy;
  mapView.onClick((p) => sim.walkTo(p));
  $('autowalk-btn').addEventListener('click', () => {
    const route = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    sim.walkRoute(route.map((l) => ({ lat: l.lat, lng: l.lng })));
    toast('Walking the route. Stories pause the walk until they finish.');
  });
  void begin(sim, true);
});

$('play-btn').addEventListener('click', () => ($('sheet').dataset.status === 'paused' ? player.resume() : player.pause()));
$('skip-btn').addEventListener('click', () => player.skip());
$('replay-btn').addEventListener('click', () => player.replay());
$('camera-btn').addEventListener('click', () => mapView.cycleMode());
$('debug-btn').addEventListener('click', () => $('hud').classList.toggle('hidden'));

loadLocations()
  .then(async (locs) => {
    locations = locs;
    proximity.setLocations(locs);
    $('route-summary').textContent = `${locs.length} stops · ${locs[0]?.name ?? ''} to ${locs[locs.length - 1]?.name ?? ''}`;
    await mapView.showLocations(locs);
    renderNext();
  })
  .catch((err) => toast(`Could not load locations: ${(err as Error).message}`));

// Keep the simulation bar above the story sheet, and tell the map which areas are covered.
const layoutObserver = new ResizeObserver(() => {
  const sheetH = $('sheet').getBoundingClientRect().height;
  document.documentElement.style.setProperty('--sheet-h', `${sheetH}px`);
  const wide = window.innerWidth >= 700;
  mapView.setObstructed($('top').getBoundingClientRect().bottom + 10, wide ? 0 : sheetH + 50);
});
layoutObserver.observe($('sheet'));
layoutObserver.observe($('top'));
