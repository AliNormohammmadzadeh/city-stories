/** Anything that can speak a sentence: the phone's own voice or an AI voice from the server. */
export interface SpeechOutput {
  readonly id: string;
  /** Speak one piece. Resolves true when spoken to the end, false if cancelled or failed. */
  say(text: string, signal?: AbortSignal): Promise<boolean>;
  /** Optional: start fetching audio for a sentence that will be spoken soon. */
  prepare?(text: string): void;
  stop(): void;
  /** Call inside a user tap so mobile browsers allow audio later. */
  unlock(): void;
}
