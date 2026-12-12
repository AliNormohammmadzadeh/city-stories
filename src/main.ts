import './polyfills';
import './style.css';
import { angleDiff, compassName, distanceMeters, offset, relativeDirection } from './geo/math';
import { FusedWalkerSource } from './fusion/fusedSource';
import { FusedLocation, isAndroidApp, isNativeApp, NativeSensors } from './sensors/nativeSensors';
import { NativeVoice } from './speech/nativeVoice';
import { WebSensors } from './sensors/webSensors';
import { MotionDetector } from './geo/motion';
import { emptyState, type WalkerSource, type WalkerState } from './geo/types';
import { loadRoute } from './locations/loader';
import type { MarkedLocation } from './locations/types';
import { ProximityEngine } from './proximity/engine';
import { SimWalkerSource } from './sim/simSource';
import type { MotionEvent, OrchestratorInfo, OrchestratorRole, ProviderInfo, RoleModels } from '../shared/types';
import type { NearbyLocation } from './proximity/engine';
import { fetchOrchestrator, fetchProviders, getServer, setServer, uploadTrip } from './ai/api';
import { getKeys, KEY_FIELDS, maskKey, setKeys } from './ai/keys';
import { IntentEngine } from './intent/engine';
import { parseTrip, TripRecorder } from './record/recorder';
import { ReplaySensorSource } from './record/replaySource';
import type { SensorSource } from './sensors/types';
import { DEFAULT_SETTINGS, DEFAULT_VOICE_INSTRUCTIONS, hasSavedSettings, loadSettings, OFFLINE_TEXT, saveSettings, type AiSettings } from './ai/settings';
import { Narrator } from './speech/narrator';
import { ServerVoice } from './speech/serverVoice';
import type { SpeechOutput } from './speech/types';
import { buildStoryContext } from './story/context';
import { StoryPlayer, type PlayerStatus } from './story/player';
import { RemoteStoryGenerator } from './story/remoteGenerator';
import { TemplateStoryGenerator } from './story/templateGenerator';
import type { StoryGenerator } from './story/types';
import { MapView, type CameraMode } from './ui/mapView';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let locations: MarkedLocation[] = [];
let walker: WalkerState = emptyState();
let activeId: string | null = null;
let city: string | undefined;
let settings: AiSettings = loadSettings();
let providers: ProviderInfo[] = [];
let orchInfo: OrchestratorInfo | null = null;
let serverOnline = false;
const mapView = new MapView($('map'));
// Android's WebView can't speak, so the Android app uses the phone's TextToSpeech through the plugin.
const browserVoice: SpeechOutput = isAndroidApp()
  ? new NativeVoice(0.98, () =>
      toast('No text-to-speech voice is working on this phone. Install "Speech Services by Google" and an English voice, or connect the story server.'),
    )
  : new Narrator('en-US');
const proximity = new ProximityEngine([]);
const intent = new IntentEngine();
let recorder: TripRecorder | null = null;

const reportAiError = (msg: string) => toast(`AI fell back to offline mode: ${msg}`);
const remoteGenerator = new RemoteStoryGenerator(() => settings.text, reportAiError, () => settings.models);
const templateGenerator = new TemplateStoryGenerator();
const serverVoice = new ServerVoice(
  () => ({ ...settings.voice, instructions: settings.voice.instructions ?? DEFAULT_VOICE_INSTRUCTIONS }),
  browserVoice,
  reportAiError,
);

function currentGenerator(): StoryGenerator {
  return serverOnline && settings.text.provider !== 'template' ? remoteGenerator : templateGenerator;
}
function currentVoice(): SpeechOutput {
  return serverOnline && settings.voice.provider !== 'browser' ? serverVoice : browserVoice;
}

const player = new StoryPlayer(
  currentGenerator(),
  currentVoice(),
  (target, storyIntent, heardIds, opts) =>
    buildStoryContext({
      target,
      intent: storyIntent,
      walker,
      nearby: walker.position ? proximity.nearby(walker.position) : [],
      locations,
      heardIds,
      style: settings.style,
      city,
      walkerIntent: intent.intent,
      directionNeutral: opts?.directionNeutral,
    }),
  // A queued place still plays if the walker is nearby (they may have stepped just past it).
  (id) => {
    if (proximity.isInside(id)) return true;
    const loc = locations.find((l) => l.id === id);
    return !!(loc && walker.position && distanceMeters(walker.position, loc) <= Math.max(loc.radiusMeters * 3, 60));
  },
  {
    onStart(loc) {
      activeId = loc.id;
      recorder?.app('story-start', { place: loc.id, intent: player.currentIntent, need: needLabel() });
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
    onAside(text) {
      toast(text, 'aside');
      recorder?.app('aside', { text });
    },
    onPrefetch(loc) {
      recorder?.app('prefetch', { place: loc.id, intent: intent.intent.summary });
    },
    onEnd(loc, completed) {
      recorder?.app('story-end', { place: loc.id, completed });
      if (completed) {
        intent.noteStoryCompleted();
        lastCompleted = { id: loc.id, at: performance.now() };
      }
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

const motion = new MotionDetector();
/** Last story that played to the end, for offering a deep dive to someone who stays. */
let lastCompleted: { id: string; at: number } | null = null;
const deepDived = new Set<string>();
/** Place the walker is currently heading to, if they left the planned route. */
let aimedId: string | null = null;
let lastSpokenMotion = 0;

function onWalker(s: WalkerState): void {
  walker = s;
  recorder?.state(s);
  mapView.updateWalker(s);
  renderHud(s);
  if (!s.position) return;
  const nearby = proximity.nearby(s.position);
  for (const entered of proximity.update(s.position, s.accuracy)) {
    recorder?.app('arrival', { place: entered.location.id, distance: Math.round(entered.distance), prefetched: player.hasPrefetched(entered.location.id) });
    // Reached the next place while the last one's story is still going: close that one
    // in a sentence so the walker hears about where they are now, not where they were.
    const playing = player.currentId;
    const cur = playing && playing !== entered.location.id ? nearby.find((n) => n.location.id === playing) : undefined;
    if (cur && (player.currentIntent === 'arrival' || player.currentIntent === 'deep-dive')) {
      const ok = player.wrapUp(
        buildStoryContext({ target: cur, intent: 'wrap-up', walker: s, nearby, locations, heardIds: player.visitedIds, style: settings.style, city, walkerIntent: intent.intent }),
        { urgent: true },
      );
      if (ok) recorder?.app('wrap-up', { place: playing, reason: 'arrived-elsewhere', at: entered.location.id });
    }
    player.enqueue(entered);
  }
  const heard = new Set(player.visitedIds);
  const ev = motion.update(s, nearby, heard);
  if (ev) onMotion(ev, nearby);
  const insideId = nearby.find((n) => proximity.isInside(n.location.id))?.location.id ?? null;
  const routeNext = locations.filter((l) => l.order !== undefined && !heard.has(l.id)).sort((a, b) => a.order! - b.order!)[0];
  intent.update(s, nearby, { heard, routeNextId: routeNext?.id ?? null, insideId });
  adaptToIntent(nearby, insideId);
  renderNext();
}

let lastIntentSummary = '';
/**
 * Acts on what the walker seems to want, as it changes:
 * - likely to reach a place within a minute → generate its story now, so it starts instantly
 * - walked away mid-story → finish the sentence and close in one line
 * - stayed on after a story → offer a deeper one
 */
function adaptToIntent(nearby: NearbyLocation[], insideId: string | null): void {
  const w = intent.intent;
  if (w.summary !== lastIntentSummary) {
    if (w.mode !== intentModeShown) recorder?.app('intent', { mode: w.mode, summary: w.summary, depth: w.depth });
    intentModeShown = w.mode;
    lastIntentSummary = w.summary;
  }

  const pre = intent.prefetchCandidate();
  if (pre && !player.hasPrefetched(pre.id) && !player.visitedIds.includes(pre.id)) {
    const n = nearby.find((x) => x.location.id === pre.id);
    if (n) player.prefetch(n);
  }

  const playing = player.currentId;
  const playingIntent = player.currentIntent;
  if (playing && (playingIntent === 'arrival' || playingIntent === 'deep-dive')) {
    const n = nearby.find((x) => x.location.id === playing);
    const leaving = n && n.distance > n.location.radiusMeters * 2.5 + 20 && (walker.speed ?? 0) > 0.5;
    if (n && leaving) {
      const ok = player.wrapUp(
        buildStoryContext({ target: n, intent: 'wrap-up', walker, nearby, locations, heardIds: player.visitedIds, style: settings.style, city, walkerIntent: w }),
      );
      if (ok) {
        recorder?.app('wrap-up', { place: playing, distance: Math.round(n.distance) });
        toast(`You're moving on, so I'll wrap up ${n.location.name}.`, 'motion');
      }
    }
  }

  if (
    !player.busy &&
    lastCompleted &&
    insideId === lastCompleted.id &&
    w.mode === 'lingering' &&
    !deepDived.has(insideId) &&
    performance.now() - lastCompleted.at > 15_000
  ) {
    const n = nearby.find((x) => x.location.id === insideId);
    if (n && n.location.details) {
      deepDived.add(insideId);
      recorder?.app('deep-dive', { place: insideId });
      toast(`You're taking your time here. A little more about ${n.location.name}…`, 'aside');
      player.enqueue(n, 'deep-dive');
    }
  }
}
let intentModeShown = '';

function needLabel(): string {
  const w = intent.intent;
  return `${w.depth}${w.focus.length ? ` · ${w.focus.join(', ')}` : ''}`;
}

function onMotion(ev: MotionEvent, nearby: NearbyLocation[]): void {
  $('hud-motion').textContent = ev.description;
  intent.noteMotion(ev);
  recorder?.app('motion', { kind: ev.kind, description: ev.description, towards: ev.towards });
  if (ev.kind === 'started' || ev.kind === 'stopped') return;
  const towards = ev.towards ? locations.find((l) => l.name === ev.towards) ?? null : null;
  if (towards) aimedId = towards.id;
  navigator.vibrate?.(ev.kind === 'reversed' ? [30, 60, 30] : 30);
  toast(capitalize(ev.description), 'motion');
  // Speak a short reaction, at most every 20 s, and not about the place whose story is playing.
  const target = nearby.find((n) => n.location.id === (towards?.id ?? nextStop()?.id));
  if (!settings.motionReactions || !target || target.location.id === player.currentId) return;
  if (Date.now() - lastSpokenMotion < 20_000) return;
  lastSpokenMotion = Date.now();
  player.interject(
    buildStoryContext({
      target,
      intent: 'motion',
      walker,
      nearby,
      locations,
      heardIds: player.visitedIds,
      style: settings.style,
      city,
      motion: ev,
      walkerIntent: intent.intent,
    }),
  );
}

const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** The stop to walk to next: lowest route order not yet heard (or the nearest unheard one). */
function nextStop(): MarkedLocation | null {
  const heard = new Set(player.visitedIds);
  const left = locations.filter((l) => !heard.has(l.id) && l.id !== activeId);
  if (!left.length) return null;
  // If the walker clearly headed for another place, follow them instead of insisting on the route.
  const aimed = left.find((l) => l.id === aimedId);
  if (aimed) return aimed;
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
  $('next-label').textContent =
    next.id === aimedId ? 'You are heading to' : next.order !== undefined ? `Next stop · ${next.order} of ${locations.length}` : 'Nearest stop';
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
  $('hud-intent').textContent = intent.intent.summary;
  $('hud-need').textContent = needLabel();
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
function toast(msg: string, kind: 'info' | 'motion' | 'aside' = 'info'): void {
  const t = $('toast');
  t.textContent = msg;
  t.dataset.kind = kind;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), 3500);
}

async function begin(source: WalkerSource, simulated: boolean): Promise<void> {
  currentVoice().unlock(); // must happen inside the tap on iOS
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

let fusedSource: FusedWalkerSource | null = null;
function startFused(sensors: SensorSource, record: boolean): void {
  if (record) {
    recorder = new TripRecorder();
    sensors = recorder.tap(sensors);
    // Field tests: send the log to the story server every 2 minutes, so nothing is lost if the phone dies.
    window.setInterval(() => void saveTrip(false), 120_000);
  }
  fusedSource = new FusedWalkerSource(sensors);
  void begin(fusedSource, false);
  window.setInterval(renderFusion, 500);
}

$('start-btn').addEventListener('click', () => {
  // Native app: OS fused location (Core Location / Google Fused Location) + gyro + steps.
  // Browser: Geolocation + DeviceMotion/Orientation. Both feed the same 20 Hz Kalman filter.
  startFused(isNativeApp() ? new NativeSensors() : new WebSensors(), true);
});

$('replay-file').addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const trip = parseTrip(JSON.parse(await file.text()));
    const speed = Number(new URLSearchParams(location.search).get('replaySpeed') ?? 1);
    const src = new ReplaySensorSource(trip, speed > 0 ? speed : 1);
    src.onEnd = () => toast('Replay finished.');
    startFused(src, false);
    $('hud').classList.remove('hidden');
    toast(`Replaying ${trip.id} (${Math.round(trip.events[trip.events.length - 1]?.t / 60000)} min)${speed !== 1 ? ` at ${speed}×` : ''}.`);
  } catch (err) {
    toast(`Could not replay: ${(err as Error).message}`);
  }
});

/** Uploads the trip log to the server; with download=true also saves it on the phone/computer. */
async function saveTrip(download: boolean): Promise<void> {
  if (!recorder) return toast('No trip is being recorded. Start walking first.');
  const json = recorder.toJSON();
  if (download && isAndroidApp()) {
    try {
      const { path } = await FusedLocation.saveFile({ name: `city-stories-trip-${recorder.log.id}.json`, data: json });
      $('hud-trip').textContent = `Saved: ${path}`;
      if (!serverOnline) toast(`Trip saved on the phone: ${path}`);
    } catch (err) {
      toast((err as Error).message);
    }
  } else if (download) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    a.download = `city-stories-trip-${recorder.log.id}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }
  if (!serverOnline) {
    if (download) toast('Trip saved on this device. The story server is offline, so it was not uploaded.');
    return;
  }
  try {
    await uploadTrip(recorder.log.id, json);
    $('hud-trip').textContent = `${recorder.log.events.length} events · uploaded ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
    if (download) toast('Trip log saved and uploaded to the story server.');
  } catch (err) {
    if (download) toast((err as Error).message);
  }
}
$('trip-export').addEventListener('click', () => void saveTrip(true));

function renderFusion(): void {
  const d = fusedSource?.diagnostics;
  if (!d) return;
  const c = d.capabilities;
  $('hud-source').textContent = c ? `${c.platform} · ${c.fusedProvider}` : '–';
  $('hud-gnss').textContent = d.gnss
    ? `${d.gnss.satellitesUsed}/${d.gnss.satellitesVisible} sats · ${d.gnss.dualFrequency === true ? 'dual-frequency' : d.gnss.dualFrequency === false ? 'single-frequency' : 'freq. unknown'}`
    : c?.platform === 'ios' ? 'iOS manages GNSS (L5 on supported iPhones)' : '–';
  $('hud-steps').textContent = `${d.steps} · ${d.cadence.toFixed(1)}/s · stride ${d.strideLength.toFixed(2)} m`;
  if (recorder) $('hud-trip').textContent = `${recorder.log.events.length} events · ${Math.round(recorder.durationSeconds / 60)} min`;
  $('hud-headacc').textContent = `±${Math.round(d.headingStd)}°${d.magneticDisturbance ? ' · magnetic disturbance' : ''}${c?.gyroscope ? '' : ' · no gyro'}`;
}

$('sim-btn').addEventListener('click', () => {
  // Start "anywhere": 150 m north of the first stop.
  const first = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
  const start = first ? offset(first, 150, 0) : { lat: 50.1109, lng: 8.6821 };
  const sim = new SimWalkerSource(start);
  (window as unknown as { cityStoriesSim: SimWalkerSource }).cityStoriesSim = sim; // handy for testing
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
$('skip-btn').addEventListener('click', () => {
  if (player.busy) {
    intent.noteSkip();
    recorder?.app('skip', { place: player.currentId });
  }
  player.skip();
});
$('replay-btn').addEventListener('click', () => {
  intent.noteWantsMore();
  recorder?.app('replay');
  player.replay();
});
$('camera-btn').addEventListener('click', () => mapView.cycleMode());
$('debug-btn').addEventListener('click', () => $('hud').classList.toggle('hidden'));

// ---- Story and voice settings ----
const sel = (id: string) => $<HTMLSelectElement>(id);

function fillSelect(el: HTMLSelectElement, items: { value: string; label: string; disabled?: boolean }[], value: string): void {
  el.replaceChildren(
    ...items.map((it) => {
      const o = document.createElement('option');
      o.value = it.value;
      o.textContent = it.label;
      o.disabled = !!it.disabled;
      return o;
    }),
  );
  el.value = items.some((i) => i.value === value && !i.disabled) ? value : items.find((i) => !i.disabled)?.value ?? '';
}

function offlineProviders(): ProviderInfo[] {
  return [
    { id: 'template', label: 'Template (no AI, offline)', kind: 'text', configured: true, models: ['facts'], defaultModel: 'facts' },
    { id: 'browser', label: "Phone's built-in voice", kind: 'tts', configured: true, models: ['system'], voices: ['default'], defaultModel: 'system', defaultVoice: 'default' },
  ];
}

function renderSettings(): void {
  const list = providers.length ? providers : offlineProviders();
  const texts = list.filter((p) => p.kind === 'text');
  const voices = list.filter((p) => p.kind === 'tts');
  const opt = (p: ProviderInfo) => ({ value: p.id, label: p.configured ? p.label : `${p.label} (no API key)`, disabled: !p.configured });
  fillSelect(sel('set-text-provider'), texts.map(opt), settings.text.provider);
  const tp = texts.find((p) => p.id === sel('set-text-provider').value);
  fillSelect(sel('set-text-model'), (tp?.models ?? []).map((m) => ({ value: m, label: m })), settings.text.model || tp?.defaultModel || '');
  fillSelect(sel('set-voice-provider'), voices.map(opt), settings.voice.provider);
  const vp = voices.find((p) => p.id === sel('set-voice-provider').value);
  fillSelect(sel('set-voice'), (vp?.voices ?? []).map((v) => ({ value: v, label: v })), settings.voice.voice || vp?.defaultVoice || '');
  fillSelect(sel('set-voice-model'), (vp?.models ?? []).map((m) => ({ value: m, label: m })), settings.voice.model || vp?.defaultModel || '');
  sel('set-tone').value = settings.style.tone;
  $<HTMLInputElement>('set-length').value = String(settings.style.lengthWords);
  $('set-length-val').textContent = `about ${settings.style.lengthWords} words`;
  $<HTMLInputElement>('set-motion').checked = settings.motionReactions;
  renderRoleModels();
  renderKeys();
  const ready = list.filter((p) => p.configured && p.id !== 'template' && p.id !== 'browser').length;
  $('settings-status').textContent = serverOnline
    ? `Connected to the story server · ${ready} AI provider${ready === 1 ? '' : 's'} ready`
    : 'Offline: stories come from the facts list and the phone voice. Start the server for AI.';
}

// ---- Model for each part (when the writer is "Auto") ----
const ROLES: OrchestratorRole[] = ['story', 'live', 'review', 'planner'];
const PROVIDER_LABEL: Record<string, string> = { anthropic: 'Claude', openai: 'OpenAI', gemini: 'Gemini' };

function renderRoleModels(): void {
  const show = !!orchInfo && sel('set-text-provider').value === 'orchestrator';
  $('set-roles').classList.toggle('hidden', !show);
  if (!show || !orchInfo) return;
  const hasKey = (provider: string) => providers.some((p) => p.kind === 'text' && p.id === provider && p.configured);
  for (const role of ROLES) {
    const def = orchInfo.roles[role].model;
    const items = orchInfo.modelOptions.map((o) => ({
      value: o.model,
      label: `${PROVIDER_LABEL[o.provider] ?? o.provider} · ${o.model}${o.model === def ? ' (default)' : ''}${hasKey(o.provider) ? '' : ' (no API key)'}`,
    }));
    fillSelect(sel(`set-model-${role}`), items, settings.models[role] || def);
  }
}

/** Only parts changed from the server's default are saved, so new defaults apply to the rest. */
function readRoleModels(): RoleModels {
  if (!orchInfo) return settings.models;
  const out: RoleModels = {};
  for (const role of ROLES) {
    const v = sel(`set-model-${role}`).value;
    if (v && v !== orchInfo.roles[role].model) out[role] = v;
  }
  return out;
}

$('set-models-reset').addEventListener('click', () => {
  settings = { ...settings, models: {} };
  saveSettings(settings);
  renderSettings();
});

// ---- API keys for testing (kept on this device) ----
function renderKeys(): void {
  const box = $('set-keys-fields');
  if (!box.childElementCount) {
    for (const f of KEY_FIELDS) {
      const label = document.createElement('label');
      label.textContent = f.label;
      const input = document.createElement('input');
      input.id = `set-key-${f.id}`;
      input.type = 'password';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = f.placeholder;
      label.append(input);
      box.append(label);
    }
  }
  const keys = getKeys();
  for (const f of KEY_FIELDS) {
    const input = $<HTMLInputElement>(`set-key-${f.id}`);
    if (document.activeElement !== input) input.value = keys[f.id] ?? '';
  }
  const saved = KEY_FIELDS.filter((f) => keys[f.id]).map((f) => `${f.label.split(' (')[0]} ${maskKey(keys[f.id]!)}`);
  const server = orchInfo ? KEY_FIELDS.filter((f) => orchInfo!.serverKeys[f.id]).map((f) => f.label.split(' (')[0]) : [];
  $('set-keys-status').textContent = [
    saved.length ? `Saved on this device: ${saved.join(', ')}.` : 'No keys saved on this device.',
    server.length ? `The server has its own key for: ${server.join(', ')}.` : '',
  ].join(' ');
}

async function applyKeys(next: Parameters<typeof setKeys>[0], message: string): Promise<void> {
  const hadEleven = !!getKeys().elevenlabs;
  setKeys(next);
  await connectServer();
  // A newly added ElevenLabs key: switch narration to it (the phone voice stays the fallback).
  const eleven = providers.find((p) => p.kind === 'tts' && p.id === 'elevenlabs' && p.configured);
  if (!hadEleven && getKeys().elevenlabs && eleven && settings.voice.provider === 'browser') {
    settings = { ...settings, voice: { provider: eleven.id, model: eleven.defaultModel, voice: eleven.defaultVoice ?? '' } };
    saveSettings(settings);
    player.setNarrator(currentVoice());
    renderSettings();
  }
  toast(serverOnline ? message : `${message} The story server isn't reachable, so they can't be used yet.`);
}

$('set-keys-save').addEventListener('click', () => {
  const next: Record<string, string> = {};
  for (const f of KEY_FIELDS) next[f.id] = $<HTMLInputElement>(`set-key-${f.id}`).value;
  void applyKeys(next, 'API keys saved on this device.');
});
$('set-keys-clear').addEventListener('click', () => {
  for (const f of KEY_FIELDS) $<HTMLInputElement>(`set-key-${f.id}`).value = '';
  void applyKeys({}, 'API keys removed from this device.');
});

function readSettings(): void {
  settings = {
    text: { provider: sel('set-text-provider').value, model: sel('set-text-model').value },
    voice: { provider: sel('set-voice-provider').value, voice: sel('set-voice').value, model: sel('set-voice-model').value },
    style: { tone: sel('set-tone').value as AiSettings['style']['tone'], lengthWords: Number($<HTMLInputElement>('set-length').value) },
    motionReactions: $<HTMLInputElement>('set-motion').checked,
    models: readRoleModels(),
  };
  saveSettings(settings);
  player.setGenerator(currentGenerator());
  player.setNarrator(currentVoice());
}

for (const id of ['set-text-provider', 'set-voice-provider']) {
  $(id).addEventListener('change', () => {
    // A new provider starts on its own default model and voice.
    if (id === 'set-text-provider') sel('set-text-model').value = '';
    else sel('set-voice').value = sel('set-voice-model').value = '';
    readSettings();
    const p = providers.find((x) => x.id === sel(id).value && x.kind === (id === 'set-text-provider' ? 'text' : 'tts'));
    if (p && id === 'set-text-provider') settings.text.model = p.defaultModel;
    if (p && id === 'set-voice-provider') settings.voice = { provider: p.id, model: p.defaultModel, voice: p.defaultVoice ?? '' };
    saveSettings(settings);
    renderSettings();
    readSettings();
  });
}
for (const id of ['set-text-model', 'set-voice', 'set-voice-model', 'set-tone', 'set-length', 'set-motion', ...ROLES.map((r) => `set-model-${r}`)]) {
  $(id).addEventListener(id === 'set-length' ? 'input' : 'change', () => {
    readSettings();
    renderSettings();
  });
}
$('settings-btn').addEventListener('click', () => {
  renderSettings();
  $('settings').classList.remove('hidden');
});
$('settings-close').addEventListener('click', () => $('settings').classList.add('hidden'));
$('settings').addEventListener('click', (e) => {
  if (e.target === $('settings')) $('settings').classList.add('hidden');
});

/** Finds the story server. In the Android app with no server set, it stays offline (template + phone voice). */
async function connectServer(): Promise<void> {
  if (isNativeApp() && !getServer()) {
    providers = [];
    serverOnline = false;
  } else {
    try {
      providers = await fetchProviders(AbortSignal.timeout(4000));
      serverOnline = true;
    } catch {
      providers = [];
      serverOnline = false;
    }
    orchInfo = serverOnline ? await fetchOrchestrator(AbortSignal.timeout(4000)).catch(() => null) : null;
  }
  if (!serverOnline && (settings.text.provider !== 'template' || settings.voice.provider !== 'browser')) {
    settings = { ...settings, text: OFFLINE_TEXT, voice: DEFAULT_SETTINGS.voice };
  } else if (serverOnline && !hasSavedSettings()) {
    // First run with a server: narrate with ElevenLabs when it has a key (the phone voice stays the fallback).
    const eleven = providers.find((p) => p.kind === 'tts' && p.id === 'elevenlabs' && p.configured);
    if (eleven) settings = { ...settings, voice: { provider: eleven.id, model: eleven.defaultModel, voice: eleven.defaultVoice ?? '' } };
  }
  player.setGenerator(currentGenerator());
  player.setNarrator(currentVoice());
  renderSettings();
}
$<HTMLInputElement>('set-server').value = getServer();
$('set-server-btn').addEventListener('click', async () => {
  setServer($<HTMLInputElement>('set-server').value);
  $('settings-status').textContent = 'Connecting…';
  await connectServer();
  toast(serverOnline ? 'Connected to the story server.' : 'Could not reach that server. Using offline stories.');
});
void connectServer();

loadRoute()
  .then(async (route) => {
    const locs = route.locations;
    locations = locs;
    city = route.city;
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

// Tell the walker when the street map couldn't load (stories and tracking still work).
window.setTimeout(() => {
  if (mapView.offline) toast('No connection for the street map. The route, stops and stories still work.');
}, 13_000);
