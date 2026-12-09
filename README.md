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
npm run dev        # https://localhost:5173 and https://<your-ip>:5173
npm test
npm run build      # static files in dist/, host anywhere with HTTPS
```

Phones only give GPS and compass to **HTTPS** pages, so the dev server uses a self-signed certificate. On your phone (same Wi-Fi), open `https://<your-computer-ip>:5173`, accept the certificate warning, tap **Start walking**, and allow location and motion access. Keep sound on.

**No phone or not in Frankfurt?** Tap **Try simulation** on a computer. You start 150 m north of the first stop. Click the map to walk there (4x walking speed), or use arrow keys / WASD. Q and E turn your head.

## How it works

```
src/
  geo/         math (distance, bearing), live GPS + compass source, walking-direction estimator
  sim/         desktop simulator (same interface as the live source)
  locations/   loads and validates public/locations.json
  proximity/   decides when you "arrive" (radius, hysteresis, cooldown, GPS accuracy filter)
  story/       StoryGenerator interface, template stub, StoryPlayer (one story at a time, queue)
  speech/      Narrator: English text to speech, speaks story sentences as they arrive
  ui/          MapLibre map (theme, 3D buildings, follow camera), stops, zones, trail, view cone
  main.ts      wiring
```

1. A `WalkerSource` (live sensors or the simulator) emits position, accuracy, speed, **course** (where you walk) and **heading** (where the phone points).
2. `ProximityEngine` reports newly entered places. It ignores fixes worse than 50 m, needs you to go 1.5× the radius away before a place counts as left, and won't repeat a place within 10 minutes.
3. `StoryPlayer` builds a `StoryContext` (place, distance, whether it is ahead / left / right / behind you, places already heard, next stop) and asks the `StoryGenerator` for sentences.
4. `Narrator` speaks each sentence as soon as it arrives, so a streaming AI generator can start talking before the full story is written.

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

## Plugging in AI story generation (later)

Implement the interface in `src/story/types.ts`:

```ts
export interface StoryGenerator {
  readonly id: string;
  generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string>; // yield sentences
}
```

Then return it from `createStoryGenerator()` in `src/story/index.ts` (selectable with `VITE_STORY_GENERATOR`). Keep API keys on a small backend, not in this browser app. The current `TemplateStoryGenerator` just speaks the facts with a direction-aware opening.

## Known limits of the MVP

- The browser stops tracking when the screen locks or the app is in the background. Keep the screen on while walking. A native wrapper fixes this.
- Compass quality varies by phone; if there is none, the walking direction is used instead.
- Voices depend on the phone's installed English voices.
