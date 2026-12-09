import type { VoiceChoice } from '../../shared/types';
import { fetchSpeech } from '../ai/api';
import type { SpeechOutput } from './types';

/**
 * AI voice from the server (ElevenLabs, OpenAI, Gemini...). Fetches audio per
 * sentence and fetches the next sentence while the current one plays, so
 * there is no gap between sentences. If a request fails, the sentence is
 * spoken with the fallback voice instead.
 */
export class ServerVoice implements SpeechOutput {
  readonly id = 'server';
  private audio = new Audio();
  private cache = new Map<string, Promise<Blob>>();
  private stopCurrent: (() => void) | null = null;

  constructor(
    private choice: () => VoiceChoice,
    private fallback: SpeechOutput,
    private onError: (msg: string) => void = () => {},
  ) {
    this.audio.preload = 'auto';
  }

  unlock(): void {
    // A silent play inside the tap lets this audio element play later without a tap.
    this.audio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
    this.audio.play().catch(() => {});
    this.fallback.unlock();
  }

  prepare(text: string): void {
    this.load(text);
  }

  async say(text: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    let blob: Blob;
    try {
      blob = await this.load(text);
    } catch (err) {
      this.cache.delete(this.key(text));
      this.onError((err as Error).message);
      return this.fallback.say(text, signal);
    }
    this.cache.delete(this.key(text));
    if (signal?.aborted) return false;
    const url = URL.createObjectURL(blob);
    try {
      return await new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => {
          this.audio.onended = this.audio.onerror = null;
          this.stopCurrent = null;
          resolve(ok);
        };
        this.stopCurrent = () => {
          this.audio.pause();
          done(false);
        };
        signal?.addEventListener('abort', () => this.stopCurrent?.(), { once: true });
        this.audio.onended = () => done(true);
        this.audio.onerror = () => done(false);
        this.audio.src = url;
        this.audio.play().catch(() => done(false));
      });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  stop(): void {
    this.stopCurrent?.();
    this.fallback.stop();
  }

  private key(text: string): string {
    const v = this.choice();
    return `${v.provider}|${v.model}|${v.voice}|${text}`;
  }

  private load(text: string): Promise<Blob> {
    const k = this.key(text);
    let p = this.cache.get(k);
    if (!p) {
      p = fetchSpeech(text, this.choice());
      p.catch(() => {}); // handled in say()
      this.cache.set(k, p);
    }
    return p;
  }
}
