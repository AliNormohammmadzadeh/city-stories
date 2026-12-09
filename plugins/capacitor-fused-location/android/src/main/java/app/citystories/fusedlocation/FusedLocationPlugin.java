package app.citystories.fusedlocation;

import android.Manifest;
import android.content.Context;
import android.hardware.GeomagneticField;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.GnssStatus;
import android.location.Location;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Bundle;
import android.os.SystemClock;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.view.WindowManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;
import com.google.android.gms.common.ConnectionResult;
import com.google.android.gms.common.GoogleApiAvailability;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/**
 * Raw sensors for City Stories' sensor fusion on Android.
 *
 * - Location: Google Fused Location Provider at PRIORITY_HIGH_ACCURACY, 1 s interval, no distance filter.
 * - GNSS status: satellites seen/used, constellations, and whether any used satellite is on
 *   L5/E5a (≈1176 MHz), i.e. the phone is actually using dual-frequency positioning.
 *   Dual-frequency is used automatically by phones whose chip supports it; apps can't force it.
 * - Compass: TYPE_ROTATION_VECTOR (gyro+accel+magnetometer fused by Android) plus magnetic declination.
 * - Gyro: TYPE_GYROSCOPE projected on gravity = yaw rate; TYPE_LINEAR_ACCELERATION on gravity = vertical accel.
 *   Sent in 100 ms batches to keep the JS bridge quiet.
 * - Steps: TYPE_STEP_DETECTOR events (one per step, low latency).
 * - Falls back to the platform GPS + network providers on phones without Google Play services.
 * - Speech: Android's TextToSpeech, because Android WebView has no Web Speech API.
 * - Keeps the screen on while tracking, and saves trip logs to the app's files folder.
 */
@CapacitorPlugin(
    name = "FusedLocation",
    permissions = {
        @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
        @Permission(alias = "activity", strings = { Manifest.permission.ACTIVITY_RECOGNITION })
    }
)
public class FusedLocationPlugin extends Plugin implements SensorEventListener {

    private FusedLocationProviderClient fused;
    private LocationCallback locationCallback;
    private LocationManager locationManager;
    private GnssStatus.Callback gnssCallback;
    private SensorManager sensors;
    private final Handler main = new Handler(Looper.getMainLooper());

    private final float[] gravity = new float[] { 0f, 0f, 9.81f };
    private final float[] linear = new float[3];
    private final float[] rotationMatrix = new float[9];
    private final float[] orientation = new float[3];
    private float declination = 0f;
    private long lastHeadingMs = 0;
    private int headingAccuracyStatus = SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM;
    private JSArray batch = new JSArray();
    private boolean running = false;
    private Boolean dualFrequencySeen = null;
    private android.location.LocationListener platformListener;
    private String providerName = "Google Fused Location Provider (high accuracy)";
    private long lastFixMs = 0;

    @SuppressWarnings("MissingPermission")
    private void startPlatformLocation(int interval, String name) {
        if (platformListener != null || locationManager == null) return;
        providerName = name;
        if (fused != null && locationCallback != null) fused.removeLocationUpdates(locationCallback);
        fused = null;
        platformListener = this::emitFix;
        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, interval, 0f, platformListener, Looper.getMainLooper());
            }
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, interval, 0f, platformListener, Looper.getMainLooper());
            }
        } catch (SecurityException ignored) {}
        JSObject d = new JSObject();
        d.put("fusedProvider", providerName);
        notifyListeners("provider", d);
    }

    private TextToSpeech tts;
    private boolean ttsReady = false;
    private final Map<String, PluginCall> pendingSpeech = new HashMap<>();
    private int utteranceSeq = 0;

    private final Runnable flush = new Runnable() {
        @Override
        public void run() {
            if (!running) return;
            if (batch.length() > 0) {
                JSObject data = new JSObject();
                data.put("samples", batch);
                data.put("clockNow", nowMs());
                batch = new JSArray();
                notifyListeners("motion", data);
            }
            main.postDelayed(this, 100);
        }
    };

    private static double nowMs() {
        return SystemClock.elapsedRealtimeNanos() / 1e6;
    }

    @PluginMethod
    public void start(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            requestAllPermissions(call, "permissionsDone");
            return;
        }
        begin(call);
    }

    @PermissionCallback
    private void permissionsDone(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Location permission denied");
            return;
        }
        begin(call);
    }

    @SuppressWarnings("MissingPermission")
    private void begin(PluginCall call) {
        Context ctx = getContext();
        running = true;
        int interval = call.getInt("intervalMs", 1000);

        locationManager = (LocationManager) ctx.getSystemService(Context.LOCATION_SERVICE);
        boolean hasPlay = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(ctx) == ConnectionResult.SUCCESS;
        lastFixMs = 0;
        if (!hasPlay) {
            // No Google Play services (e.g. some Huawei phones): raw GPS + network location instead.
            startPlatformLocation(interval, "Android GPS provider (no Google Play services)");
        } else {
        fused = LocationServices.getFusedLocationProviderClient(ctx);
        LocationRequest req = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, interval)
            .setMinUpdateIntervalMillis(Math.max(200, interval / 2))
            .setMinUpdateDistanceMeters(0f)
            .setWaitForAccurateLocation(false)
            .setMaxUpdateDelayMillis(0)
            .build();
        locationCallback = new LocationCallback() {
            @Override
            public void onLocationResult(LocationResult result) {
                for (Location loc : result.getLocations()) emitFix(loc);
            }
        };
        final int iv = interval;
        fused.requestLocationUpdates(req, locationCallback, Looper.getMainLooper())
            .addOnFailureListener(err -> startPlatformLocation(iv, "Android GPS provider (fused location failed: " + err.getMessage() + ")"));
        // Outdated or broken Play services can accept the request and never deliver.
        // If nothing arrives in 20 s while GPS has fixes, switch to the GPS provider.
        main.postDelayed(() -> {
            if (running && lastFixMs == 0 && platformListener == null) startPlatformLocation(iv, "Android GPS provider (fused location gave no fixes)");
        }, 20_000);
        }

        // A walking tour is used with the screen on; don't let the phone sleep mid-story.
        getActivity().runOnUiThread(() -> getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON));
        gnssCallback = new GnssStatus.Callback() {
            @Override
            public void onSatelliteStatusChanged(GnssStatus status) {
                emitGnss(status);
            }
        };
        try {
            locationManager.registerGnssStatusCallback(gnssCallback, main);
        } catch (SecurityException ignored) {}

        sensors = (SensorManager) ctx.getSystemService(Context.SENSOR_SERVICE);
        Sensor rot = sensors.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR);
        Sensor gyro = sensors.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
        Sensor grav = sensors.getDefaultSensor(Sensor.TYPE_GRAVITY);
        Sensor lin = sensors.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
        Sensor step = sensors.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR);
        int rate = 20_000; // 50 Hz
        if (rot != null) sensors.registerListener(this, rot, rate);
        if (gyro != null) sensors.registerListener(this, gyro, rate);
        if (grav != null) sensors.registerListener(this, grav, rate);
        if (lin != null) sensors.registerListener(this, lin, rate);
        boolean stepOk = false;
        if (step != null && getPermissionState("activity") == PermissionState.GRANTED) {
            stepOk = sensors.registerListener(this, step, SensorManager.SENSOR_DELAY_FASTEST);
        }
        main.removeCallbacks(flush);
        main.postDelayed(flush, 100);

        JSObject ret = new JSObject();
        ret.put("platform", "android");
        ret.put("fusedProvider", providerName);
        ret.put("gyroscope", gyro != null);
        ret.put("compass", rot != null);
        ret.put("stepEvents", stepOk);
        ret.put("clockNow", nowMs());
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        running = false;
        if (fused != null && locationCallback != null) fused.removeLocationUpdates(locationCallback);
        if (locationManager != null && platformListener != null) locationManager.removeUpdates(platformListener);
        getActivity().runOnUiThread(() -> getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON));
        if (locationManager != null && gnssCallback != null) locationManager.unregisterGnssStatusCallback(gnssCallback);
        if (sensors != null) sensors.unregisterListener(this);
        main.removeCallbacks(flush);
        call.resolve();
    }

    private void emitFix(Location loc) {
        lastFixMs = SystemClock.elapsedRealtime();
        JSObject d = new JSObject();
        d.put("lat", loc.getLatitude());
        d.put("lng", loc.getLongitude());
        d.put("accuracy", loc.hasAccuracy() ? loc.getAccuracy() : 50);
        if (loc.hasSpeed()) d.put("speed", loc.getSpeed());
        if (loc.hasSpeedAccuracy()) d.put("speedAccuracy", loc.getSpeedAccuracyMetersPerSecond());
        if (loc.hasBearing()) d.put("course", loc.getBearing());
        if (loc.hasBearingAccuracy()) d.put("courseAccuracy", loc.getBearingAccuracyDegrees());
        d.put("t", loc.getElapsedRealtimeNanos() / 1e6);
        d.put("clockNow", nowMs());
        d.put("source", fused != null ? "android-fused" : "android-gps");
        notifyListeners("fix", d);
        GeomagneticField f = new GeomagneticField((float) loc.getLatitude(), (float) loc.getLongitude(), (float) loc.getAltitude(), System.currentTimeMillis());
        declination = f.getDeclination();
    }

    private void emitGnss(GnssStatus s) {
        int used = 0;
        boolean l5Used = false;
        Set<String> constellations = new HashSet<>();
        for (int i = 0; i < s.getSatelliteCount(); i++) {
            if (!s.usedInFix(i)) continue;
            used++;
            constellations.add(constellationName(s.getConstellationType(i)));
            if (s.hasCarrierFrequencyHz(i)) {
                float mhz = s.getCarrierFrequencyHz(i) / 1e6f;
                if (mhz > 1160f && mhz < 1195f) l5Used = true; // L5 / E5a / B2a
            }
        }
        if (l5Used) dualFrequencySeen = true;
        else if (dualFrequencySeen == null && used > 6) dualFrequencySeen = false;
        JSObject d = new JSObject();
        d.put("satellitesVisible", s.getSatelliteCount());
        d.put("satellitesUsed", used);
        d.put("dualFrequency", dualFrequencySeen);
        d.put("constellations", new JSArray(constellations));
        notifyListeners("gnss", d);
    }

    private static String constellationName(int t) {
        switch (t) {
            case GnssStatus.CONSTELLATION_GPS: return "GPS";
            case GnssStatus.CONSTELLATION_GALILEO: return "Galileo";
            case GnssStatus.CONSTELLATION_GLONASS: return "GLONASS";
            case GnssStatus.CONSTELLATION_BEIDOU: return "BeiDou";
            case GnssStatus.CONSTELLATION_QZSS: return "QZSS";
            case GnssStatus.CONSTELLATION_SBAS: return "SBAS";
            default: return "Other";
        }
    }

    // ---------------------------------------------------------------- speech

    private int ttsAttempts = 0;
    private String ttsError = null;

    @Override
    public void load() {
        initTts();
    }

    private void initTts() {
        ttsAttempts++;
        tts = new TextToSpeech(getContext(), status -> {
            if (status != TextToSpeech.SUCCESS) {
                ttsError = "TextToSpeech init failed (" + status + ")";
                // Engines sometimes fail on the first try right after boot or install.
                if (ttsAttempts < 3) main.postDelayed(this::initTts, 5000);
                return;
            }
            ttsError = null;
            tts.setLanguage(Locale.US);
            // Prefer a high-quality, offline English voice when the phone has one.
            Voice best = null;
            try {
                for (Voice v : tts.getVoices()) {
                    if (!v.getLocale().getLanguage().equals("en")) continue;
                    if (v.getFeatures() != null && v.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED)) continue;
                    if (best == null || score(v) > score(best)) best = v;
                }
            } catch (Exception ignored) {}
            if (best != null) tts.setVoice(best);
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) {}
                @Override public void onDone(String id) { finishSpeech(id, true); }
                @Override public void onError(String id) { finishSpeech(id, false); }
                @Override public void onStop(String id, boolean interrupted) { finishSpeech(id, false); }
            });
            ttsReady = true;
        });
    }

    private static int score(Voice v) {
        int s = v.getQuality();
        if (!v.isNetworkConnectionRequired()) s += 50;
        if (v.getLocale().getCountry().equals("US")) s += 20;
        return s;
    }

    private void finishSpeech(String id, boolean completed) {
        PluginCall c;
        synchronized (pendingSpeech) { c = pendingSpeech.remove(id); }
        if (c == null) return;
        JSObject r = new JSObject();
        r.put("completed", completed);
        c.resolve(r);
    }

    /** Speaks one sentence; resolves { completed } when it ends or is stopped. */
    @PluginMethod
    public void speak(PluginCall call) {
        String text = call.getString("text", "");
        if (!ttsReady) {
            call.reject("Speech engine not ready");
            return;
        }
        String id = "cs-" + (++utteranceSeq);
        synchronized (pendingSpeech) { pendingSpeech.put(id, call); }
        Bundle params = new Bundle();
        tts.setSpeechRate(call.getFloat("rate", 1.0f));
        int res = tts.speak(text, TextToSpeech.QUEUE_ADD, params, id);
        if (res != TextToSpeech.SUCCESS) finishSpeech(id, false);
    }

    @PluginMethod
    public void stopSpeaking(PluginCall call) {
        if (tts != null) tts.stop();
        // onStop isn't called on every Android version; resolve anything still waiting.
        Map<String, PluginCall> left;
        synchronized (pendingSpeech) { left = new HashMap<>(pendingSpeech); }
        for (String id : left.keySet()) finishSpeech(id, false);
        call.resolve();
    }

    @PluginMethod
    public void speechInfo(PluginCall call) {
        JSObject r = new JSObject();
        r.put("ready", ttsReady);
        r.put("error", ttsError);
        r.put("voice", ttsReady && tts.getVoice() != null ? tts.getVoice().getName() : null);
        call.resolve(r);
    }

    // ---------------------------------------------------------------- files

    /** Saves a text file (trip log) under Android/data/<app>/files/trips/ and returns its path. */
    @PluginMethod
    public void saveFile(PluginCall call) {
        String name = call.getString("name", "trip.json").replaceAll("[^A-Za-z0-9._-]", "_");
        String data = call.getString("data", "");
        try {
            File dir = getContext().getExternalFilesDir("trips");
            if (dir == null) dir = new File(getContext().getFilesDir(), "trips");
            if (!dir.exists() && !dir.mkdirs()) throw new Exception("Cannot create " + dir);
            File f = new File(dir, name);
            try (FileOutputStream out = new FileOutputStream(f)) {
                out.write(data.getBytes(StandardCharsets.UTF_8));
            }
            JSObject r = new JSObject();
            r.put("path", f.getAbsolutePath());
            call.resolve(r);
        } catch (Exception ex) {
            call.reject("Could not save file: " + ex.getMessage());
        }
    }

    @Override
    protected void handleOnDestroy() {
        if (tts != null) tts.shutdown();
        super.handleOnDestroy();
    }

    @Override
    public void onSensorChanged(SensorEvent e) {
        double t = e.timestamp / 1e6; // elapsedRealtime base
        switch (e.sensor.getType()) {
            case Sensor.TYPE_GRAVITY:
                System.arraycopy(e.values, 0, gravity, 0, 3);
                break;
            case Sensor.TYPE_LINEAR_ACCELERATION:
                System.arraycopy(e.values, 0, linear, 0, 3);
                break;
            case Sensor.TYPE_GYROSCOPE: {
                double n = Math.sqrt(gravity[0] * gravity[0] + gravity[1] * gravity[1] + gravity[2] * gravity[2]);
                if (n < 1e-3) break;
                double ux = gravity[0] / n, uy = gravity[1] / n, uz = gravity[2] / n; // "up"
                double yawRate = -(e.values[0] * ux + e.values[1] * uy + e.values[2] * uz) * 180.0 / Math.PI;
                double accV = linear[0] * ux + linear[1] * uy + linear[2] * uz;
                JSObject s = new JSObject();
                s.put("t", t);
                s.put("yawRate", yawRate);
                s.put("accV", accV);
                batch.put(s);
                break;
            }
            case Sensor.TYPE_ROTATION_VECTOR: {
                long nowWall = SystemClock.elapsedRealtime();
                if (nowWall - lastHeadingMs < 100) break;
                lastHeadingMs = nowWall;
                SensorManager.getRotationMatrixFromVector(rotationMatrix, e.values);
                SensorManager.getOrientation(rotationMatrix, orientation);
                double heading = Math.toDegrees(orientation[0]) + declination;
                heading = ((heading % 360) + 360) % 360;
                double acc;
                if (e.values.length > 4 && e.values[4] > 0) acc = Math.toDegrees(e.values[4]);
                else acc = headingAccuracyStatus == SensorManager.SENSOR_STATUS_ACCURACY_HIGH ? 8
                    : headingAccuracyStatus == SensorManager.SENSOR_STATUS_ACCURACY_MEDIUM ? 15
                    : headingAccuracyStatus == SensorManager.SENSOR_STATUS_ACCURACY_LOW ? 30 : 45;
                JSObject d = new JSObject();
                d.put("heading", heading);
                d.put("accuracy", acc);
                d.put("t", t);
                d.put("clockNow", nowMs());
                notifyListeners("heading", d);
                break;
            }
            case Sensor.TYPE_STEP_DETECTOR: {
                JSObject d = new JSObject();
                d.put("t", t);
                d.put("clockNow", nowMs());
                notifyListeners("step", d);
                break;
            }
            default:
                break;
        }
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {
        if (sensor.getType() == Sensor.TYPE_ROTATION_VECTOR || sensor.getType() == Sensor.TYPE_MAGNETIC_FIELD) headingAccuracyStatus = accuracy;
    }
}
