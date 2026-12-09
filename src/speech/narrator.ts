/**
 * Speaks text with the browser's built-in speech (Web Speech API), English.
 * Pieces are queued so a streaming story is spoken as it arrives.
 */
import type { SpeechOutput } from './types';

export class Narrator implements SpeechOutput {
  readonly id = 'browser';
  private voice: SpeechSynthesisVoice | null = null;
  private synth = window.speechSynthesis;

  constructor(private lang = 'en-US', private rate = 0.98) {
    if (!this.synth) return;
    const pick = () => {
      const voices = this.synth.getVoices();
      const en = voices.filter((v) => v.lang.toLowerCase().startsWith('en'));
      // Prefer higher-quality voices when the platform offers them.
      this.voice =
        en.find((v) => /natural|neural|premium|enhanced|google/i.test(v.name) && v.lang === this.lang) ??
        en.find((v) => v.lang === this.lang) ??
        en[0] ??
        null;
    };
    pick();
    this.synth.addEventListener?.('voiceschanged', pick);
  }

  get supported(): boolean {
    return !!this.synth;
  }

  /** iOS only allows speech after a user tap; call this inside the Start button handler. */
  unlock(): void {
    if (!this.synth) return;
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    this.synth.speak(u);
  }

  /** Speak one piece. Resolves true if it was spoken to the end, false if cancelled. */
  say(text: string, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      // No speech engine, or one with no voices installed: pace the story by reading time.
      if (!this.synth || this.synth.getVoices().length === 0) {
        // No speech: wait roughly as long as reading takes so the flow still works.
        setTimeout(() => resolve(true), Math.min(8000, text.length * 55));
        return;
      }
      if (signal?.aborted) return resolve(false);
      const u = new SpeechSynthesisUtterance(text);
      u.lang = this.lang;
      u.rate = this.rate;
      if (this.voice) u.voice = this.voice;
      // Watchdog: some browsers drop the end event (long text, no audio device).
      const watchdog = setTimeout(() => {
        this.synth.cancel();
        resolve(true);
      }, 6000 + text.length * 120);
      const done = (ok: boolean) => {
        clearTimeout(watchdog);
        resolve(ok);
      };
      u.onend = () => done(true);
      u.onerror = () => done(false);
      signal?.addEventListener('abort', () => done(false), { once: true });
      this.synth.speak(u);
    });
  }

  stop(): void {
    this.synth?.cancel();
  }
}
