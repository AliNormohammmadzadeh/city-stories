# City Stories (MVP)

Walk anywhere in the city. The app tracks where you are, which way you are walking and which way your phone is pointing. When you get close to one of the marked places, it tells you that place's story out loud, in English.

The first test route is 8 stops in Frankfurt's Altstadt, from Kleinmarkthalle to the Eiserner Steg (`public/locations.json`, sources in `docs/frankfurt-altstadt-sources.md`).

## Stack and why

- **Mobile web app** (Vite + TypeScript, no framework) that also ships as a **native app** through Capacitor 9 (`android/`, iOS added on a Mac). The browser version is for quick tests; the native app is for field tests, because it gets the OS fused location and the raw gyroscope and step sensors.
- **MapLibre GL + OpenFreeMap** for the map: vector tiles, 3D buildings, rotates with your heading. Free, no API key. Style tweaks live in `src/ui/mapStyle.ts`.
- **Location**: native plugin `plugins/capacitor-fused-location` uses Apple Core Location at `kCLLocationAccuracyBestForNavigation` and Google's Fused Location Provider at `PRIORITY_HIGH_ACCURACY`, plus gyroscope, compass and step events. In a browser it falls back to the Geolocation and DeviceMotion APIs.
- **Sensor fusion** (`src/fusion/`): a Kalman filter blends GPS, steps and gyroscope into a smooth position and heading every 50 ms.
- **Web Speech API** for text to speech. Built in and free; can be swapped for a cloud voice later.
- **Vitest** for tests.

## Run it

```bash
npm install
npm run dev        # app: https://localhost:5173 and https://<your-ip>:5173
npm run server     # optional story server for AI text and voices (see below)
npm test
npm run build      # static files in dist/, host anywhere with HTTPS
```

Phones only give GPS and compass to **HTTPS** pages, so the dev server uses a self-signed certificate. On your phone (same Wi-Fi), open `https://<your-computer-ip>:5173`, accept the certificate warning, tap **Start walking**, and allow location and motion access. Keep sound on.

**No phone or not in Frankfurt?** Tap **Try simulation** on a computer. You start 150 m north of the first stop. Click the map to walk there (4x walking speed), or use arrow keys / WASD. Q and E turn your head.

## How it works

```
shared/        code used by both app and server: prompt builder, story types, sentence splitter, offline template
server/        story server (holds API keys): text, voice and live-voice providers behind one interface
  providers/   text.ts (Claude, OpenAI, Gemini, template) · tts.ts (ElevenLabs, OpenAI, Gemini) · realtime.ts (OpenAI Realtime)
src/
  geo/         math, live GPS + compass, walking-direction estimator, MotionDetector (turns, U-turns, stops, "heading to")
  sim/         desktop simulator (same interface as the live source)
  locations/   loads and validates public/locations.json
  proximity/   decides when you "arrive" (radius, hysteresis, cooldown, GPS accuracy filter)
  story/       StoryContext builder, StoryPlayer (one story at a time, queue, asides), template + remote generators
  speech/      SpeechOutput: phone voice (Narrator) or AI voice from the server (ServerVoice, prefetches the next sentence)
  ai/          API client and saved provider settings
  ui/          MapLibre map (theme, 3D buildings, follow camera), stops, zones, trail, view cone
  playground/  side-by-side provider comparison + live voice test
  main.ts      wiring
```

1. A `WalkerSource` (live sensors or the simulator) emits position, accuracy, speed, **course** (where you walk) and **heading** (where the phone points).
2. `ProximityEngine` reports newly entered places (accuracy filter, enter/leave hysteresis, 10 minute cooldown).
3. `MotionDetector` watches the walking direction using the compass while you move (reacts in about 1.5 s) and the GPS course as a check. A change only counts once it has held for 1.5 s, so glancing around doesn't trigger it. It reports `turned`, `reversed`, `stopped`, `started` and `heading-to` (which unheard place you are now walking towards).
4. On arrival, `StoryPlayer` builds a `StoryContext` (place facts, where it is relative to you, nearby places with distance and direction, what you already heard, next stop, local time, tone and length) and asks the generator for sentences. Sentences are spoken as they arrive.
5. On a turn, the app vibrates, shows it, switches the next-stop card to the place you are heading for, and (if "React when I change direction" is on) speaks a short aside: after the current sentence if a story is playing, or right away if not. At most one spoken reaction every 20 seconds.

## Native app, fused location and sensor fusion

**Location.** The app asks the operating system for its best fused fix. That is Core Location with `BestForNavigation` and the `.fitness` activity type on iPhone, and the Fused Location Provider at high accuracy (1 s) on Android. Dual-frequency GNSS (L1 + L5) is used automatically by phones that have it; apps can't switch it on. On Android the plugin reads `GnssStatus` and reports whether L5 satellites are being used (shown in the debug panel as "dual-frequency"). iOS doesn't expose satellite data, so it shows "iOS manages GNSS". Dual-frequency phones: Pixel 6 Pro / 7 and later, Galaxy S21 and later (most models), iPhone 14 Pro and later.

**Fusion** (`src/fusion/fusedSource.ts`, ticks at 20 Hz):
- Position and velocity: a 4-state Kalman filter in local metres. GPS corrects it about once a second, and fixes more than 4σ off (multipath jumps in narrow streets) are rejected. Between fixes, steps × stride along the heading move you forward. When no steps come for 2 s it holds you still, so you don't drift. Stride length is learned from GPS speed.
- Heading: the gyroscope predicts the turn rate and the compass corrects it. The filter learns the gyro bias and trusts the compass less when it jumps (magnetic disturbance near metal and trams).
- In a simulated test, the fused position is about 2 m off on average against about 10 m for raw GPS (`tests/fusion.test.ts`).

**Build the Android app** (Capacitor CLI needs Node 24):

```bash
VITE_API_BASE=https://your-story-server.example npm run build
npx -y -p node@24 node node_modules/@capacitor/cli/bin/capacitor sync android
cd android && ./gradlew assembleDebug     # app/build/outputs/apk/debug/app-debug.apk
```

Full Android guide (install, connect the server, browser-only testing, troubleshooting): `docs/ANDROID.md`. iOS needs a Mac with Xcode, see `docs/FIELD_TEST.md`.

## Knowing what the walker wants

`src/intent/engine.ts` reads the walker continuously and works out:
- **Where they are heading.** It keeps a running probability for every unheard place, based on how well each lines up with the walking direction. Old evidence fades within about 8 s, so a turn changes the answer within seconds. The next route stop gets a small boost, and a place hidden behind a nearer one on the same line gets less (you'll reach the nearer one first). It also gives an ETA for each place.
- **How they move**: heading-to, exploring, hurrying, standing, lingering (standing inside a place) or turning-back.
- **What they look at**: the phone held on a place for 2 s while standing.
- **What they like**: time spent at each kind of place, and whether they skip stories (they want less) or replay them (they want more).

From that it decides what the next story needs: depth (brief, standard or deep), length, and which parts of the sight's background to lead with. That decision, plus a one-line summary, goes into every prompt under "What the walker seems to want".

The app acts on it in real time (`adaptToIntent` in `src/main.ts`):
- **Prefetch.** When a place is at least 60% likely and under a minute away, its story is generated now, without "left" or "right". On arrival a where-to-look line is spoken first and the story starts with no wait.
- **Wrap-up.** If the walker walks away mid-story, the current sentence finishes and the story closes in one line.
- **Deep dive.** If the walker stays at a place 15 s after its story ends, they get a deeper one (stories, people, details to look at).
- **Turns.** These still get the short spoken reaction from round 2.

## Trip recorder (field tests)

Every walk with real sensors is recorded: raw fixes, compass, gyro and steps, GNSS status, the fused position 5 times a second, and every decision (arrival, prefetch, story start and end, turn, intent change, skip, wrap-up, deep dive). The log uploads to the story server every 2 minutes (`POST /api/trips/:id`, saved in `TRIPS_DIR`, default `./trips`). You can also save it from the debug panel. To re-run a walk at your desk through the same filter and story logic, use **Replay a recorded walk** on the start screen; add `?replaySpeed=4` to the URL to run it faster.

## AI providers

Start the story server next to the app:

```bash
cp .env.example .env   # add the keys you have
npm run server         # http://localhost:8787 (the app reaches it through /api)
npm run dev            # app on https://localhost:5173, playground on /playground.html
```

| Kind | Providers | Where |
| --- | --- | --- |
| Story text | Anthropic Claude, OpenAI, Google Gemini, offline template | `server/providers/text.ts` |
| Voice (TTS) | ElevenLabs, OpenAI, Google Gemini, phone's built-in voice | `server/providers/tts.ts`, `src/speech/` |
| Live voice conversation | OpenAI Realtime (WebRTC) | `server/providers/realtime.ts`, `src/playground/main.ts` |

- **Choosing in the app:** the gear button opens Story and voice settings: writer and model, voice and model, tone, length, and turn reactions. Choices are saved on the phone. Providers without a key show as "(no API key)".
- **Comparing:** `/playground.html` sets up a moment (place, direction, distance, arriving / approaching / turned) and runs up to 4 lanes side by side, measuring time to first sentence, total time, word count and time to first sound. It shows the exact prompt every model receives. The live voice panel opens a real-time conversation that starts with the place's story and lets you interrupt with questions.
- **Model names** change often. They live in `ai.config.json`; edit them there, no code change.
- **Prompt:** `shared/prompt.ts`. Every text provider gets the same system and user prompt.
- **Adding a provider:** add an adapter object to the matching `*Providers` map in `server/providers/`, an entry in `ai.config.json`, and its key name in `server/config.ts`.
- **Safety net:** if the server or a provider fails before the first sentence, the app falls back to the offline template and the phone voice, and shows a short notice.

### Model orchestrator

The default story writer in the app is **Auto** (text provider `orchestrator`, `server/orchestrator/`). The server picks the model for each request:

| Job | Model | When |
| --- | --- | --- |
| Stop stories | Claude Opus 5.5 (`claude-opus-5-5`) | Written ahead of arrival (prefetch or `npm run pregenerate`), then cached per stop. On a cache miss at arrival it streams at low effort. |
| Live, in-walk | Claude Haiku 5.5 (`claude-haiku-5-5`) | Turn / reroute lines, teasers, wrap-ups, "tell me more" (deep dive), questions (`POST /api/ask`) |
| Fact-check and translation | Claude Sonnet 5.5 (`claude-sonnet-5-5`) | Every story before it is cached. Removes claims the brief doesn't support; translates when `STORY_LANGUAGE` isn't `en`. A story that fails review is spoken but not cached. |
| Tour director | Claude Sonnet 5.5 | `POST /api/plan`: picks and orders real places into a route. Ids it makes up are dropped. |
| Narration | ElevenLabs | Chosen automatically on first run when `ELEVENLABS_API_KEY` is set; the phone's voice takes over for any sentence that fails, and offline. |
| Places and routes | OpenStreetMap (Overpass, no key) or Google Places / Routes | `PLACES_PROVIDER`, `ROUTES_PROVIDER`, `GOOGLE_MAPS_API_KEY`. Models only write about places from this data. |

- **Change models and add keys in the app:** Settings → when the writer is "Auto", pick the model for each part from Claude, OpenAI or Gemini. "API keys for testing" takes a key per provider (Anthropic, OpenAI, Gemini, ElevenLabs, Google Maps). Keys are saved only on the device and sent to your story server in a header with each request; the server uses them for that request and never stores or logs them. Set `ALLOW_CLIENT_KEYS=false` on the server to ignore them. A part whose provider has no key fails with a message naming the key to add, and the app falls back to the offline story.
- **Config:** roles, effort, token limits and prices are in `ai.config.json` under `orchestrator`; model ids can be overridden with `ORCH_STORY_MODEL`, `ORCH_LIVE_MODEL`, `ORCH_REVIEW_MODEL`, `ORCH_PLANNER_MODEL` (see `.env.example`).
- **Cache:** finished stories are kept in `STORY_CACHE_DIR` (default `./story-cache`), keyed by the stop's facts, tone, length, depth, next stop, language and writer model. Change any of these and a fresh story is written.
- **Costs:** every model call is priced per model and per job. `GET /api/costs` shows totals since start, and `logs/model-costs.jsonl` gets one line per call. Narration characters are logged too.
- **Pre-generate a route:** `npm run pregenerate` (options: `--lang de`, `--force`, `--file`, `--tone`, `--words`).
- **No Anthropic key:** Auto falls back to the offline template, and tours are planned nearest-first.
- Other endpoints: `GET /api/orchestrator` (what runs where), `GET /api/places?lat=&lng=&radius=`, `POST /api/pregenerate`.

Not yet verified against live APIs (no keys in the build environment): the Claude, OpenAI, Gemini, ElevenLabs and Realtime adapters, and the Overpass, Google Places and Google Routes calls, compile against the current SDKs and follow their docs, but have not made a real call. The orchestrator is tested with those APIs mocked, including the real Anthropic SDK against a fake HTTP server. The template provider, the server routes and the whole app flow are covered by tests and a simulated walk.

## Editing the locations

Edit `public/locations.json`. No rebuild is needed in dev; just reload. Each place:

| field | required | meaning |
| --- | --- | --- |
| `name`, `lat`, `lng` | yes | decimal degrees |
| `radiusMeters` | no (60) | how close before the story starts |
| `id` | no | made from the name if missing |
| `order` | no | position in the walking route; used to announce the next stop |
| `category`, `character` | no | what kind of place and its mood, used for narration |
| `facts` | no | short statements the story is built from |
| `sources` | no | pages to crawl later for richer content |
| `details` | no | researched background: `summary`, `timeline` [{year, event}], `architecture`, `people`, `stories`, `highlights`, `lookFor`, `practical` {visitMinutes, notes}, `sourceNotes`. Prompts pick sections by what the walker needs (`shared/details.ts`). |

Stops 6 (Alte Nikolaikirche) and 7 (Historisches Museum) are only 26 m apart, so they have a 15 m radius. If both trigger, they play one after the other.

## Writing your own story generator

Implement the interface in `src/story/types.ts`:

```ts
export interface StoryGenerator {
  readonly id: string;
  generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string>; // yield sentences
}
```

Most new AI providers belong on the server (see AI providers above). A browser-side generator is only needed for something that must run on the device.

## Known limits of the MVP

- The browser version stops tracking when the screen locks. The native app keeps working in the foreground, but background tracking isn't enabled yet, so keep the screen on.
- The iOS plugin code has not been compiled yet (that needs a Mac). The Android plugin builds.
- Intent thresholds (60% / 60 s prefetch, 15 s linger, 2.5× radius wrap-up) are first guesses. Tune them from field-test trip logs.
- Compass quality varies by phone; if there is none, the walking direction is used instead.
- Voices depend on the phone's installed English voices.
