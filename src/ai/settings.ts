import type { RoleModels, StoryStyle, TextModelChoice, VoiceChoice } from '../../shared/types';

/** Which providers the walker app uses. Saved on the device. */
export interface AiSettings {
  text: TextModelChoice;
  voice: VoiceChoice;
  style: StoryStyle;
  /** Speak a short reaction when the walker changes direction. */
  motionReactions: boolean;
  /** Model for each part when the writer is "Auto". Empty = the server's defaults (Opus, Haiku, Sonnet). */
  models: RoleModels;
}

export const DEFAULT_SETTINGS: AiSettings = {
  // The server's orchestrator picks the model per request (and uses the template without an AI key).
  text: { provider: 'orchestrator', model: 'auto' },
  voice: { provider: 'browser', voice: 'default' },
  style: { tone: 'warm', lengthWords: 110 },
  motionReactions: true,
  models: {},
};

/** Default speaking style for providers that accept voice instructions (OpenAI TTS, Gemini TTS). */
export const DEFAULT_VOICE_INSTRUCTIONS =
  'Speak like a friendly local guide walking beside the listener: warm, relaxed, natural pauses, gentle smile in the voice. Not a news reader.';

const KEY = 'city-stories.ai-settings.v1';

/** Used when the story server can't be reached. */
export const OFFLINE_TEXT: TextModelChoice = { provider: 'template', model: 'facts' };

/** True once the walker has saved their own choices on this device. */
export function hasSavedSettings(): boolean {
  try {
    return localStorage.getItem(KEY) !== null;
  } catch {
    return false;
  }
}

export function loadSettings(): AiSettings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    /* storage unavailable */
  }
  return structuredClone(DEFAULT_SETTINGS);
}

export function saveSettings(s: AiSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}
