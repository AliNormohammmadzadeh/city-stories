# City Stories (MVP)

Walk anywhere in the city. The app tracks where you are, which way you are walking and which way your phone is pointing. When you get close to one of the marked places, it tells you that place's story out loud, in English.

The first test route is 8 stops in Frankfurt's Altstadt, from Kleinmarkthalle to the Eiserner Steg (`public/locations.json`, sources in `docs/frankfurt-altstadt-sources.md`).

## Stack and why

- **Mobile web app** (Vite + TypeScript, no framework). Runs in the phone's browser, so there is no app store step and you can test on the street the same day. It can be wrapped as a native app later (e.g. Capacitor) if background tracking is needed.
- **MapLibre GL + OpenFreeMap** for the map: vector tiles, 3D buildings, rotates with your heading. Free, no API key. Style tweaks live in `src/ui/mapStyle.ts`.
- **Geolocation API** for position, **DeviceOrientation** for the compass.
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

Not yet verified against live APIs (no keys in the build environment): the Claude, OpenAI, Gemini, ElevenLabs and Realtime adapters compile against the current SDKs and follow their docs, but have not made a real call. The template provider, the server routes and the whole app flow are covered by tests and a simulated walk.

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

- The browser stops tracking when the screen locks or the app is in the background. Keep the screen on while walking. A native wrapper fixes this.
- Compass quality varies by phone; if there is none, the walking direction is used instead.
- Voices depend on the phone's installed English voices.
