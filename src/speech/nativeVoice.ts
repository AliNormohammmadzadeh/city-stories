import { FusedLocation } from '../sensors/nativeSensors';
import type { SpeechOutput } from './types';

/**
 * The phone's own voice inside the Android app. Android's WebView has no Web
 * Speech API, so sentences go to Android TextToSpeech through the native
 * plugin. Same behaviour as the browser Narrator: one sentence per call,
 * resolves true when spoken to the end.
 *
 * If the phone has no working speech engine, the story still moves on: each
 * sentence is shown for about as long as it takes to read, and `onUnavailable`
 * fires once so the app can tell the walker.
 */
export class NativeVoice implements SpeechOutput {
  readonly id = 'browser';
  private unavailableUntil = 0;
  private warned = false;

  constructor(
    private rate = 0.98,
    private onUnavailable: () => void = () => {},
  ) {}

  async say(text: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    if (Date.now() < this.unavailableUntil) return this.readingPause(text, signal);
    const onAbort = () => void FusedLocation.stopSpeaking();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // The engine can take a few seconds to start after launch.
      for (let i = 0; i < 12; i++) {
        try {
          const r = await FusedLocation.speak({ text, rate: this.rate });
          return r.completed && !signal?.aborted;
        } catch (err) {
          if (!/not ready/i.test((err as Error).message)) throw err;
          if (signal?.aborted) return false;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      throw new Error('Speech engine not ready');
    } catch (err) {
      console.warn('Native speech unavailable', err);
      this.unavailableUntil = Date.now() + 30_000; // try the engine again later
      if (!this.warned) {
        this.warned = true;
        this.onUnavailable();
      }
      return this.readingPause(text, signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /** No voice: wait about as long as reading the sentence takes. */
  private readingPause(text: string, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(!signal?.aborted), Math.min(8000, 1200 + text.length * 45));
      signal?.addEventListener('abort', () => (clearTimeout(t), resolve(false)), { once: true });
    });
  }

  stop(): void {
    void FusedLocation.stopSpeaking();
  }

  unlock(): void {}
}
