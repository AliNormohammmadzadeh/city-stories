import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { Fix, GnssStatus, SensorCapabilities, SensorSink, SensorSource } from './types';

interface NativeStartResult extends Omit<SensorCapabilities, 'dualFrequencyCapable'> {
  clockNow: number;
}
type Stamped<T> = T & { clockNow: number };

interface FusedLocationPlugin {
  start(opts: { intervalMs?: number }): Promise<NativeStartResult>;
  stop(): Promise<void>;
  /** Android only: TextToSpeech (WebView has no Web Speech API). */
  speak(opts: { text: string; rate?: number }): Promise<{ completed: boolean }>;
  stopSpeaking(): Promise<void>;
  speechInfo(): Promise<{ ready: boolean; voice: string | null }>;
  /** Android only: writes a file to Android/data/<app>/files/trips/. */
  saveFile(opts: { name: string; data: string }): Promise<{ path: string }>;
  addListener(e: 'fix', cb: (d: Stamped<Partial<Fix> & { lat: number; lng: number; accuracy: number; t: number; source: Fix['source'] }>) => void): Promise<PluginListenerHandle>;
  addListener(e: 'heading', cb: (d: Stamped<{ heading: number; accuracy: number; t: number }>) => void): Promise<PluginListenerHandle>;
  addListener(e: 'motion', cb: (d: Stamped<{ samples: { t: number; yawRate: number; accV: number }[] }>) => void): Promise<PluginListenerHandle>;
  addListener(e: 'step', cb: (d: Stamped<{ t: number }>) => void): Promise<PluginListenerHandle>;
  addListener(e: 'gnss', cb: (d: GnssStatus) => void): Promise<PluginListenerHandle>;
  addListener(e: 'provider', cb: (d: { fusedProvider: string }) => void): Promise<PluginListenerHandle>;
  addListener(e: 'error', cb: (d: { message: string }) => void): Promise<PluginListenerHandle>;
}

export const FusedLocation = registerPlugin<FusedLocationPlugin>('FusedLocation');

export const isNativeApp = (): boolean => Capacitor.isNativePlatform();
export const isAndroidApp = (): boolean => Capacitor.getPlatform() === 'android';

/**
 * Sensors from the native plugin (plugins/capacitor-fused-location):
 * Core Location / Fused Location Provider, compass, gyro, steps, GNSS status.
 * Native timestamps are moved onto the page clock (performance.now) so they
 * line up with the fusion filter's ticks.
 */
export class NativeSensors implements SensorSource {
  private handles: PluginListenerHandle[] = [];

  async start(sink: SensorSink): Promise<SensorCapabilities> {
    // native time → page time, from each event's clockNow
    const toPage = (t: number, clockNow: number) => performance.now() - (clockNow - t);
    let dual: boolean | null = null;
    this.handles.push(
      await FusedLocation.addListener('fix', (d) =>
        sink.fix({
          lat: d.lat,
          lng: d.lng,
          accuracy: d.accuracy,
          speed: d.speed ?? null,
          speedAccuracy: d.speedAccuracy ?? null,
          course: d.course ?? null,
          courseAccuracy: d.courseAccuracy ?? null,
          t: toPage(d.t, d.clockNow),
          source: d.source,
        }),
      ),
      await FusedLocation.addListener('heading', (d) => sink.heading({ heading: d.heading, accuracy: d.accuracy, t: toPage(d.t, d.clockNow) })),
      await FusedLocation.addListener('motion', (d) =>
        sink.motion(d.samples.map((s) => ({ t: toPage(s.t, d.clockNow), yawRate: s.yawRate, accV: s.accV }))),
      ),
      await FusedLocation.addListener('step', (d) => sink.step(toPage(d.t, d.clockNow))),
      await FusedLocation.addListener('gnss', (g) => {
        if (g.dualFrequency !== null) dual = g.dualFrequency;
        sink.gnss(g);
      }),
      await FusedLocation.addListener('error', (e) => console.warn('FusedLocation', e.message)),
      // The plugin switched location source (e.g. fused location gave nothing, now raw GPS).
      await FusedLocation.addListener('provider', (d) => {
        if (caps) caps.fusedProvider = d.fusedProvider;
      }),
    );
    let caps: SensorCapabilities | null = null;
    const r = await FusedLocation.start({ intervalMs: 1000 });
    caps = {
      platform: r.platform,
      fusedProvider: r.fusedProvider,
      gyroscope: r.gyroscope,
      compass: r.compass,
      stepEvents: r.stepEvents,
      dualFrequencyCapable: dual,
    };
    return caps;
  }

  stop(): void {
    void FusedLocation.stop();
    this.handles.forEach((h) => void h.remove());
    this.handles = [];
  }
}
