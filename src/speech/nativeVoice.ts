import { FusedLocation } from '../sensors/nativeSensors';
import type { SpeechOutput } from './types';

/**
 * The phone's own voice inside the Android app. Android's WebView has no Web
 * Speech API, so sentences go to Android TextToSpeech through the native
 * plugin. Same behaviour as the browser Narrator: one sentence per call,
 * resolves true when spoken to the end.
 */
export class NativeVoice implements SpeechOutput {
  readonly id = 'browser';

  constructor(private rate = 0.98) {}

  async say(text: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const onAbort = () => void FusedLocation.stopSpeaking();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // The engine may still be starting right after launch.
      for (let i = 0; i < 20; i++) {
        try {
          const r = await FusedLocation.speak({ text, rate: this.rate });
          return r.completed && !signal?.aborted;
        } catch (err) {
          if (!/not ready/i.test((err as Error).message)) throw err;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      return false;
    } catch (err) {
      console.warn('Native speech failed', err);
      return false;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  stop(): void {
    void FusedLocation.stopSpeaking();
  }

  unlock(): void {}
}
