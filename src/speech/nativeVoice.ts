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
  private failures = 0;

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
          // Watchdog: some engines (or phones without an audio route) never report
          // "done". Don't let one sentence block the story.
          const limit = sentenceTimeLimit(text);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const r = await Promise.race([
            FusedLocation.speak({ text, rate: this.rate }),
            new Promise<null>((res) => (timer = setTimeout(() => res(null), limit))),
          ]);
          clearTimeout(timer);
          if (r === null) {
            void FusedLocation.stopSpeaking();
            throw new Error(`Speech did not finish within ${Math.round(limit / 1000)} s`);
          }
          this.failures = 0;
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
      // Try the engine again later; back off further each time it fails.
      this.failures++;
      this.unavailableUntil = Date.now() + Math.min(300_000, 30_000 * 2 ** (this.failures - 1));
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

/** Longest a sentence may take to speak: generous reading time plus engine start-up. */
export function sentenceTimeLimit(text: string): number {
  return 6000 + text.length * 120;
}
