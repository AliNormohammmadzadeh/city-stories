# Field test in Frankfurt: what you need

The goal is one person walking the 8-stop Altstadt route (Kleinmarkthalle to Eiserner Steg, about 1.2 km, 60–90 minutes) with the native app. We check that location, direction and intent are right, that stories arrive on time and fit, and we bring back a trip log for every walk.

## 1. People
- **Walker**: a tester who doesn't know the app well (fresh eyes). Fluent English.
- **Observer** (recommended): walks a few metres behind and notes the time of anything odd: a wrong stop, a late story, a wrong direction, a confusing line.
- **Consent**: the trip log contains exact GPS tracks. Get written consent and say where logs are stored and for how long.

## 2. Phones
| Use | Recommended | Why |
| --- | --- | --- |
| Android (main) | Pixel 7 or later, or Galaxy S22 or later | Dual-frequency GNSS (L1+L5), good gyro. The app shows "dual-frequency" when L5 is used. |
| iPhone (second) | iPhone 14 Pro or later | Dual-frequency GPS; Core Location is very good in old streets. |
| Comparison (optional) | an older single-frequency phone | Shows how much dual-frequency helps in the narrow streets around the Dom-Römer quarter. |

Also bring: wired or Bluetooth **headphones**, a **power bank**, and a mobile data plan (the AI story server is online). Turn on Wi-Fi scanning and Google Location Accuracy (Android), and Precise Location (iPhone). Before you start, do a figure-8 with the phone to calibrate the compass.

## 3. Builds
**Android**: the debug APK can be sideloaded. Turn on "Install unknown apps" for the file manager or browser, then install `app-debug.apk`. For a proper tester build, set up a signing key and either use the Play Console internal testing track or keep sideloading.

**iOS**: this needs a Mac.
1. Install Xcode 16+ and Node 24. Run `npm install`, then `npx cap add ios` and `npx cap sync ios`.
2. In `ios/App/App/Info.plist` add:
   - `NSLocationWhenInUseUsageDescription`: "City Stories uses your location to tell you about places as you reach them."
   - `NSMotionUsageDescription`: "Motion sensors keep your position and direction smooth between GPS fixes."
   - `NSLocationTemporaryUsageDescriptionDictionary` with key `WalkingTour`: "Precise location is needed to know which building you are standing at."
   - Optional, for screen-off walking later: `UIBackgroundModes` → `location`.
3. You need an **Apple Developer account** ($99/year). Use it to install on the tester's phone with Xcode or through **TestFlight**.
4. The Swift plugin hasn't been compiled yet, so expect a short fix round on first build.

## 4. Story server and keys
- Host the server (`npm start`) somewhere with **HTTPS**, e.g. Fly.io, Render, Railway or a small VPS behind Caddy. The phone must reach it over mobile data.
- Set these on the server:
  - `ANTHROPIC_API_KEY` (main story model).
  - `OPENAI_API_KEY` or `ELEVENLABS_API_KEY` (voice).
  - `ALLOWED_ORIGINS=https://localhost,capacitor://localhost`.
  - `TRIPS_DIR=/data/trips` on a persistent disk.
  - `TRIP_UPLOAD_TOKEN=<random>`.
- Build the app pointing to it: `VITE_API_BASE=https://<server> VITE_TRIP_UPLOAD_TOKEN=<same token> npm run build`, then `cap sync`, then build the APK or iOS app.
- Before going out, check: open the settings, see "Connected to the story server", and play a story in the simulation.
- Budget: one walk is about 10–20 story generations plus voice. Put a monthly spend limit on every provider account.

## 5. On the day
1. Charge everything. Set screen auto-lock to "never" (background tracking isn't on yet).
2. Start about 150 m from Kleinmarkthalle (e.g. Konstablerwache) so the arrival and prefetch can be seen.
3. Open the debug panel (the "i" button) for the first minute. Check:
   - Sensors shows `android · fused-location` or `ios · corelocation`.
   - GNSS shows dual-frequency (Android).
   - Steps count up as you walk.
   - Heading ± is under 15°.
4. Walk the route at a normal pace. At each stop, the observer notes:
   - when the story started and whether there was a wait;
   - whether "look to your left/right" was right;
   - whether the story fit (the walker hurrying gets a short one, the walker stopped gets more).
5. Planned scenarios:
   - **Sharp turn**: at the Römerberg, walk towards the Paulskirche, then turn and head for the river. The app should notice within about 2 s and change "You are heading to".
   - **Leave mid-story**: walk away from the cathedral after two sentences. The story should close in one line.
   - **Linger**: stay at Römerberg 30 s after the story ends. You should get a deeper story.
   - **Hurry**: walk fast between two stops. The next story should be short.
   - **Skip twice**: later stories should get shorter.
   - **Narrow streets**: watch the blue dot in the lanes between the Dom and Römer. It should stay on the right side of the buildings.
6. At the end, tap **Save trip log** in the debug panel. It is also uploaded automatically every 2 minutes.

## 6. After the walk
- Collect the trip logs from the server (`TRIPS_DIR`) and the phone.
- Replay each one at a desk (start screen → "Replay a recorded walk"), and compare against the observer's notes.
- Tune the intent thresholds and the stop radii, especially the 15 m radii of Alte Nikolaikirche and Historisches Museum, from what the logs show.

## Checklist
- [ ] Tester recruited, consent signed
- [ ] Android phone with dual-frequency GNSS, APK installed
- [ ] (Optional) iPhone 14 Pro+, Mac + Xcode + Apple Developer account, TestFlight build
- [ ] Story server hosted on HTTPS with keys, CORS origins, trips dir and upload token
- [ ] App built with `VITE_API_BASE` (+ `VITE_TRIP_UPLOAD_TOKEN`)
- [ ] Spend limits on AI accounts
- [ ] Headphones, power bank, data plan
- [ ] Simulation run on the phone the day before
- [ ] Observer sheet printed (stop, time, problem)
