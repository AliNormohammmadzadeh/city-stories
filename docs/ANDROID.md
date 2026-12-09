# Android: build, install and test

The MVP field test runs on **Android**. There are three ways to try City Stories, from quickest to most realistic:

| Way | Needs | Location | Good for |
| --- | --- | --- | --- |
| **A. Simulation in any browser** | a laptop | simulated walk | Seeing stories, intent, the map, settings. No sensors. |
| **B. Phone browser** (Chrome on Android) | laptop + phone on the same Wi-Fi | browser GPS + compass | A quick walk without installing anything. Lower accuracy, and it stops when the screen locks. |
| **C. Android app (APK)** | an Android 8+ phone | **Google Fused Location (high accuracy), gyro, step sensor, dual-frequency detection** | The real field test. |

Use **C** for testing in Frankfurt. A and B are for trying things out at a desk.

---

## A. Browser simulation (no phone)

```bash
npm install
npm run dev               # https://localhost:5173
npm run server            # optional: AI stories (needs API keys in .env)
```

Open https://localhost:5173 and accept the certificate warning. Tap **Try the simulation**. Click the map to walk there, or press **Walk the route**. Arrow keys or WASD walk, and Q/E turn your head. The "i" button shows the debug panel: the intent guess, how deep the next story should be, sensors and the trip log.

## B. Phone browser (no install)

1. Laptop and phone on the same Wi-Fi. Run `npm run dev` (and `npm run server`).
2. On the phone, open Chrome at `https://<laptop-ip>:5173` (the address `npm run dev` prints). Accept the certificate warning.
3. Tap **Start walking** and allow location and motion.

Limits: browser GPS only (no fused provider, gyro or step sensor from the OS), and tracking stops when the screen locks.

## C. Android app

### Install the ready-made APK
1. Copy `city-stories-debug.apk` to the phone (USB, Google Drive, email…).
2. Open it. Android asks to allow installing from this source: allow it once.
3. Open **City Stories**, tap **Start walking**, and allow **location ("precise")** and **physical activity** (step counting).

Over USB with developer mode on: `adb install -r city-stories-debug.apk`.

### Build the APK yourself
Needs **Node 24**, **JDK 21** and the **Android SDK** (Android Studio installs it).

```bash
npm install
npm run build                                   # web app → dist/
npx cap sync android                            # copy into the Android project (Capacitor CLI needs Node 24)
cd android && ./gradlew assembleDebug           # → android/app/build/outputs/apk/debug/app-debug.apk
```

Or open the `android/` folder in Android Studio and press **Run** with the phone plugged in.

On Node 22 or older, run the Capacitor CLI through Node 24 without installing it:
`npx -y -p node@24 node node_modules/@capacitor/cli/bin/capacitor sync android`

### Connect the app to the story server (AI stories and voices)
Without a server the app works **offline**. Stories come from the researched facts, and the phone's own voice (Android TextToSpeech) reads them.

For AI stories:
1. Run the server: `npm run server` on a laptop, or host it with HTTPS for the street (see `docs/FIELD_TEST.md`).
2. In the app, tap the **settings** button, type the server address in **Story server** (e.g. `http://192.168.1.20:8787` on the same Wi-Fi, or `https://stories.example.com`), and tap **Connect**. The address is saved on the phone.
3. Pick the story writer and voice. "Connected to the story server" means it worked.

You can also bake the address into the build: `VITE_API_BASE=https://stories.example.com npm run build`.

The server must allow the app's origin. The default `ALLOWED_ORIGINS` already includes `https://localhost` (the Android app).

### What the Android app uses
- **Google Fused Location Provider** at `PRIORITY_HIGH_ACCURACY`, every 1 s. On phones without Google Play services it falls back to the raw GPS and network providers.
- **GNSS status**: satellites used, and whether L5/E5a signals are used. The debug panel shows "dual-frequency" when they are. Phones choose this themselves; apps can't force it.
- **Sensors** at 50 Hz: rotation vector (compass, with magnetic declination), gyroscope, gravity, linear acceleration, and the step detector.
- **Sensor fusion** in the app: a Kalman filter turns all of that into a smooth position and heading every 50 ms.
- **TextToSpeech** for the offline voice, because Android's WebView can't speak by itself. The phone's best installed English voice is used. For a nicer voice, install "Speech Services by Google" and download the English (US) voice pack.
- **The screen stays on** while you walk. Background tracking isn't enabled in the MVP.

### Trip logs on Android
Each walk is recorded. In the debug panel, **Save trip log** writes it to `Android/data/app.citystories.walk/files/trips/`. To pull it to a laptop:
`adb pull /sdcard/Android/data/app.citystories.walk/files/trips/ .`
When a story server is connected, logs are also uploaded every 2 minutes. Replay a log at a desk with **Replay a recorded walk** on the start screen.

### Troubleshooting
| Symptom | Fix |
| --- | --- |
| Blue dot jumps around or is far off | Turn on Settings → Location → **Google Location Accuracy** and Wi-Fi scanning, and walk in the open for 30 s. Check "GPS accuracy" in the debug panel. |
| Arrow or heading points the wrong way | Calibrate the compass (figure-8 with the phone). If "Heading ±" stays above 30°, move away from metal and tram lines. |
| "Steps 0" while walking | Allow the **Physical activity** permission (Settings → Apps → City Stories → Permissions). |
| No voice | Turn up media volume. Check Settings → System → Languages → Text-to-speech output has an English voice installed. |
| "Could not reach that server" | Phone and laptop on the same Wi-Fi, server running (`npm run server`), and the address includes `http://` and the port `:8787`. |
| Map is blank | The map tiles need internet (mobile data). |

## What has been tested
- **Unit tests** (`npm test`, 47 tests): fusion, intent, prompts, the story player (prefetch, wrap-up, deep dive, voice failures), trip record and replay, and the server.
- **Android 11 emulator, Chrome 83 WebView** (an old WebView on purpose). The APK installs and opens with the street map. A GPS walk of all 8 stops ran through the native plugin: arrivals detected, stories started early (prefetched), previous stories wrapped up on arrival, and a deep dive played at the last stop. The trip log saved on the phone and was pulled with `adb`.
  - Running it found and fixed:
    - no voice on Android 11+;
    - missing browser features in old WebViews;
    - console flooding in debug builds;
    - speed reading too high when the phone is busy;
    - speed stuck at 0 without a step sensor;
    - stories stuck on a voice that never reports "done";
    - stops skipped while a long story played.
- **Not tested yet**:
  - a real phone outdoors, including dual-frequency GNSS, real step and gyro data, and audio through headphones;
  - the AI providers with real API keys.
  The field test in `docs/FIELD_TEST.md` covers these.

### Testing on an emulator yourself
Android Studio → Device Manager → a Pixel with a **Google APIs** image. Then:
1. Install the APK with `adb install -r city-stories-debug.apk`.
2. Simulate a walk with the emulator's **Extended controls → Location → Routes** (or `adb emu geo fix <lng> <lat>` once a second).
3. The emulator has no step sensor, so tracking relies on GPS there.
