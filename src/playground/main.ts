import '../polyfills';
import './playground.css';
import { buildPrompt } from '../../shared/prompt';
import type { ProviderInfo, RelDir, StoryIntent, StoryRequestContext, VoiceChoice } from '../../shared/types';
import { createRealtimeSession, fetchProviders, fetchSpeech, streamStory } from '../ai/api';
import { DEFAULT_VOICE_INSTRUCTIONS } from '../ai/settings';
import { loadRoute } from '../locations/loader';
import type { MarkedLocation } from '../locations/types';
import { Narrator } from '../speech/narrator';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const sel = (id: string) => $<HTMLSelectElement>(id);

let providers: ProviderInfo[] = [];
let locations: MarkedLocation[] = [];
let city: string | undefined;
const browserVoice = new Narrator('en-US');

// ---------- the moment ----------
function scene(): StoryRequestContext {
  const idx = Number(sel('sc-place').value) || 0;
  const loc = locations[idx];
  const route = [...locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const pos = route.indexOf(loc);
  const heard = $<HTMLInputElement>('sc-heard').checked ? route.slice(0, pos) : [];
  const intent = sel('sc-intent').value as StoryIntent;
  const neighbours = locations
    .filter((l) => l !== loc)
    .map((l) => ({ l, d: Math.hypot((l.lat - loc.lat) * 111_320, (l.lng - loc.lng) * 71_500) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3);
  return {
    intent,
    city,
    place: { id: loc.id, name: loc.name, category: loc.category, character: loc.character, facts: loc.facts },
    distanceMeters: Number($<HTMLInputElement>('sc-distance').value),
    direction: sel('sc-direction').value as RelDir,
    facingCompass: 'north',
    walkingCompass: 'north',
    speedKmh: 4.5,
    nearby: neighbours.map(({ l, d }) => ({ name: l.name, distanceMeters: Math.round(d), direction: null, heard: heard.includes(l) })),
    heardNames: heard.map((l) => l.name),
    nextStopName: route[pos + 1]?.name ?? null,
    motion: intent === 'motion' ? { kind: 'turned', description: $<HTMLInputElement>('sc-motion').value } : undefined,
    localTime: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
    style: { tone: sel('sc-tone').value as StoryRequestContext['style']['tone'], lengthWords: Number($<HTMLInputElement>('sc-length').value) },
  };
}

function renderScene(): void {
  $('sc-distance-val').textContent = `${$<HTMLInputElement>('sc-distance').value} m`;
  $('sc-length-val').textContent = `about ${$<HTMLInputElement>('sc-length').value} words`;
  $('sc-motion-wrap').classList.toggle('hidden', sel('sc-intent').value !== 'motion');
  if (!locations.length) return;
  const p = buildPrompt(scene());
  $('sc-prompt').textContent = `SYSTEM\n${p.system}\n\nUSER\n${p.user}`;
}

// ---------- helpers ----------
function fill(el: HTMLSelectElement, items: { value: string; label: string; disabled?: boolean }[], value?: string): void {
  el.replaceChildren(
    ...items.map((it) => {
      const o = document.createElement('option');
      o.value = it.value;
      o.textContent = it.label;
      o.disabled = !!it.disabled;
      return o;
    }),
  );
  const ok = items.find((i) => i.value === value && !i.disabled) ?? items.find((i) => !i.disabled) ?? items[0];
  if (ok) el.value = ok.value;
}
const byKind = (k: ProviderInfo['kind']) => providers.filter((p) => p.kind === k);
const opt = (p: ProviderInfo) => ({ value: p.id, label: p.configured ? p.label : `${p.label} (no key)`, disabled: !p.configured });
const ms = (n: number) => (n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(1)} s`);

// ---------- lanes ----------
interface Lane {
  el: HTMLElement;
  sentences: string[];
  abort: AbortController | null;
  run(): Promise<void>;
}
const lanes: Lane[] = [];
const PRESETS: [string, string][] = [
  ['anthropic', 'elevenlabs'],
  ['openai', 'openai'],
  ['gemini', 'gemini'],
];

function addLane(preset?: [string, string]): void {
  const el = ($<HTMLTemplateElement>('lane-tpl').content.firstElementChild as HTMLElement).cloneNode(true) as HTMLElement;
  const q = <T extends HTMLElement>(c: string) => el.querySelector(`.${c}`) as T;
  const lane: Lane = { el, sentences: [], abort: null, run };
  lanes.push(lane);
  $('lanes').appendChild(el);
  renumber();

  const text = q<HTMLSelectElement>('l-text');
  const textModel = q<HTMLSelectElement>('l-text-model');
  const voice = q<HTMLSelectElement>('l-voice');
  const voiceName = q<HTMLSelectElement>('l-voice-name');
  const voiceModel = q<HTMLSelectElement>('l-voice-model');
  q<HTMLInputElement>('l-instructions').value = DEFAULT_VOICE_INSTRUCTIONS;

  const pickText = (want?: string) => {
    fill(text, byKind('text').map(opt), want ?? text.value);
    const p = providers.find((x) => x.kind === 'text' && x.id === text.value);
    fill(textModel, (p?.models ?? []).map((m) => ({ value: m, label: m })), p?.defaultModel);
  };
  const pickVoice = (want?: string) => {
    fill(voice, byKind('tts').map(opt), want ?? voice.value);
    const p = providers.find((x) => x.kind === 'tts' && x.id === voice.value);
    fill(voiceName, (p?.voices ?? []).map((v) => ({ value: v, label: v })), p?.defaultVoice);
    fill(voiceModel, (p?.models ?? []).map((m) => ({ value: m, label: m })), p?.defaultModel);
  };
  pickText(preset?.[0]);
  pickVoice(preset?.[1]);
  text.addEventListener('change', () => pickText());
  voice.addEventListener('change', () => pickVoice());

  const out = q('l-out');
  const set = (c: string, t: string) => (q(c).textContent = t);
  const playBtn = q<HTMLButtonElement>('l-play');
  const stopBtn = q<HTMLButtonElement>('l-stop');

  async function run(): Promise<void> {
    lane.abort?.abort();
    const abort = new AbortController();
    lane.abort = abort;
    lane.sentences = [];
    out.replaceChildren();
    out.classList.remove('error');
    set('m-first', 'First sentence …');
    set('m-total', 'Total …');
    set('m-words', '– words');
    playBtn.disabled = true;
    stopBtn.disabled = false;
    try {
      for await (const e of streamStory(scene(), { provider: text.value, model: textModel.value }, abort.signal)) {
        if (e.type === 'sentence') {
          lane.sentences.push(e.text);
          const s = document.createElement('span');
          s.textContent = e.text + ' ';
          out.appendChild(s);
          if (lane.sentences.length === 1) set('m-first', `First sentence ${ms(e.ms)}`);
        } else if (e.type === 'done') {
          set('m-total', `Total ${ms(e.ms)}`);
        } else if (e.type === 'error') {
          throw new Error(e.message);
        }
      }
      set('m-words', `${lane.sentences.join(' ').split(/\s+/).filter(Boolean).length} words`);
    } catch (err) {
      if (!abort.signal.aborted) {
        out.classList.add('error');
        out.textContent = (err as Error).message;
      }
    } finally {
      stopBtn.disabled = true;
      playBtn.disabled = lane.sentences.length === 0;
    }
  }

  async function play(): Promise<void> {
    lane.abort?.abort();
    const abort = new AbortController();
    lane.abort = abort;
    stopBtn.disabled = false;
    playBtn.disabled = true;
    const choice: VoiceChoice = {
      provider: voice.value,
      voice: voiceName.value,
      model: voiceModel.value,
      instructions: q<HTMLInputElement>('l-instructions').value || undefined,
    };
    const spans = [...out.children] as HTMLElement[];
    const t0 = performance.now();
    set('m-audio', 'First sound …');
    try {
      // Fetch all sentences up front (in order) so playback has no gaps.
      const audio = choice.provider === 'browser' ? [] : lane.sentences.map((s) => fetchSpeech(s, choice, abort.signal));
      audio.forEach((p) => p.catch(() => {}));
      for (let i = 0; i < lane.sentences.length && !abort.signal.aborted; i++) {
        spans.forEach((s, j) => s.classList.toggle('now', j === i));
        if (choice.provider === 'browser') {
          if (i === 0) set('m-audio', `First sound ${ms(Math.round(performance.now() - t0))}`);
          await browserVoice.say(lane.sentences[i], abort.signal);
          continue;
        }
        const blob = await audio[i];
        if (i === 0) set('m-audio', `First sound ${ms(Math.round(performance.now() - t0))}`);
        await playBlob(blob, abort.signal);
      }
    } catch (err) {
      if (!abort.signal.aborted) set('m-audio', `Voice error: ${(err as Error).message}`);
    } finally {
      spans.forEach((s) => s.classList.remove('now'));
      stopBtn.disabled = true;
      playBtn.disabled = false;
    }
  }

  q('l-run').addEventListener('click', () => void run());
  playBtn.addEventListener('click', () => {
    browserVoice.unlock();
    void play();
  });
  stopBtn.addEventListener('click', () => {
    lane.abort?.abort();
    browserVoice.stop();
  });
  q('lane-remove').addEventListener('click', () => {
    lane.abort?.abort();
    el.remove();
    lanes.splice(lanes.indexOf(lane), 1);
    renumber();
  });
}

function renumber(): void {
  lanes.forEach((l, i) => ((l.el.querySelector('.lane-name') as HTMLElement).textContent = `Lane ${String.fromCharCode(65 + i)}`));
  $<HTMLButtonElement>('add-lane').disabled = lanes.length >= 4;
}

function playBlob(blob: Blob, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const a = new Audio(url);
    const end = () => {
      URL.revokeObjectURL(url);
      resolve();
    };
    a.onended = end;
    a.onerror = end;
    signal.addEventListener('abort', () => {
      a.pause();
      end();
    }, { once: true });
    a.play().catch(end);
  });
}

// ---------- live voice (WebRTC) ----------
let live: { pc: RTCPeerConnection; stream: MediaStream; audio: HTMLAudioElement } | null = null;

function log(who: string, text: string, append = false): void {
  const box = $('rt-log');
  const last = box.lastElementChild as HTMLElement | null;
  if (append && last?.dataset.who === who) {
    last.querySelector('span')!.textContent += text;
  } else {
    const p = document.createElement('p');
    p.dataset.who = who;
    const b = document.createElement('b');
    b.textContent = who + ': ';
    const s = document.createElement('span');
    s.textContent = text;
    p.append(b, s);
    box.appendChild(p);
  }
  box.scrollTop = box.scrollHeight;
}

async function startLive(): Promise<void> {
  $<HTMLButtonElement>('rt-start').disabled = true;
  $('rt-state').textContent = 'Connecting…';
  try {
    const session = await createRealtimeSession(scene(), sel('rt-provider').value, sel('rt-model').value, sel('rt-voice').value);
    const pc = new RTCPeerConnection();
    const audio = new Audio();
    audio.autoplay = true;
    pc.ontrack = (e) => (audio.srcObject = e.streams[0]);
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    pc.addTrack(stream.getTracks()[0], stream);
    const dc = pc.createDataChannel('oai-events');
    dc.addEventListener('open', () => {
      // Ask the guide to start talking straight away.
      dc.send(JSON.stringify({ type: 'response.create' }));
    });
    dc.addEventListener('message', (m) => {
      const e = JSON.parse(m.data);
      if (/^response\.(output_)?audio_transcript\.delta$/.test(e.type)) log('Guide', e.delta, true);
      else if (e.type === 'conversation.item.input_audio_transcription.completed') log('You', e.transcript);
      else if (e.type === 'error') log('Error', e.error?.message ?? 'unknown');
    });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const res = await fetch(session.sdpUrl, {
      method: 'POST',
      body: offer.sdp,
      headers: { Authorization: `Bearer ${session.clientSecret}`, 'Content-Type': 'application/sdp' },
    });
    if (!res.ok) throw new Error(`Live connection failed (${res.status})`);
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    live = { pc, stream, audio };
    $('rt-state').textContent = `Live with ${session.model}. Speak any time.`;
    $<HTMLButtonElement>('rt-stop').disabled = false;
  } catch (err) {
    $('rt-state').textContent = (err as Error).message;
    $<HTMLButtonElement>('rt-start').disabled = false;
  }
}

function stopLive(): void {
  live?.pc.close();
  live?.stream.getTracks().forEach((t) => t.stop());
  live = null;
  $('rt-state').textContent = 'Stopped.';
  $<HTMLButtonElement>('rt-start').disabled = false;
  $<HTMLButtonElement>('rt-stop').disabled = true;
}

function renderLive(): void {
  const rts = byKind('realtime');
  fill(sel('rt-provider'), rts.map(opt), sel('rt-provider').value);
  const p = rts.find((x) => x.id === sel('rt-provider').value);
  fill(sel('rt-model'), (p?.models ?? []).map((m) => ({ value: m, label: m })), p?.defaultModel);
  fill(sel('rt-voice'), (p?.voices ?? []).map((v) => ({ value: v, label: v })), p?.defaultVoice);
  $<HTMLButtonElement>('rt-start').disabled = !p?.configured;
}

// ---------- start ----------
async function init(): Promise<void> {
  const route = await loadRoute();
  locations = route.locations;
  city = route.city;
  fill(sel('sc-place'), locations.map((l, i) => ({ value: String(i), label: `${l.order ?? i + 1}. ${l.name}` })));
  try {
    providers = await fetchProviders(AbortSignal.timeout(4000));
    const ready = providers.filter((p) => p.configured && !['template', 'browser'].includes(p.id));
    $('pg-status').textContent = ready.length
      ? `Server connected. Ready: ${ready.map((p) => `${p.label} (${p.kind})`).join(', ')}.`
      : 'Server connected, but no API keys are set. Add keys to .env and restart the server. The offline template and phone voice still work.';
  } catch {
    $('pg-status').textContent = 'Story server not running. Start it with "npm run server", then reload.';
    $('pg-status').classList.add('warn');
  }
  for (const p of PRESETS) addLane(p);
  renderLive();
  renderScene();
}

for (const id of ['sc-place', 'sc-intent', 'sc-direction', 'sc-distance', 'sc-motion', 'sc-tone', 'sc-length', 'sc-heard']) {
  $(id).addEventListener('input', renderScene);
}
$('sc-copy').addEventListener('click', () => navigator.clipboard?.writeText($('sc-prompt').textContent ?? ''));
$('add-lane').addEventListener('click', () => addLane(['template', 'browser']));
$('run-all').addEventListener('click', () => lanes.forEach((l) => void l.run()));
$('rt-provider').addEventListener('change', renderLive);
$('rt-start').addEventListener('click', () => void startLive());
$('rt-stop').addEventListener('click', stopLive);

void init();
