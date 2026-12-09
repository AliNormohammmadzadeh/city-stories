/** Shared between the browser app and the server. */

export type RelDir = 'ahead' | 'right' | 'behind' | 'left';

export interface PlaceFacts {
  id: string;
  name: string;
  category?: string;
  character?: string;
  facts: string[];
}

export interface NearbyPlace {
  name: string;
  distanceMeters: number;
  direction: RelDir | null;
  heard: boolean;
}

/** A change in how the walker moves, detected on the phone. */
export interface MotionEvent {
  kind: 'turned' | 'stopped' | 'started' | 'reversed' | 'heading-to';
  /** Short human description, e.g. "turned left, now walking towards the cathedral". */
  description: string;
  /** Place the walker now seems to be heading to, if any. */
  towards?: string;
}

export type StoryIntent =
  /** Full story when arriving at a place. */
  | 'arrival'
  /** Short spoken reaction to a direction change. */
  | 'motion'
  /** A short teaser for a place coming up. */
  | 'teaser';

export interface StoryStyle {
  tone: 'warm' | 'playful' | 'historian' | 'calm';
  /** Target length of an arrival story, in words. */
  lengthWords: number;
}

/** Everything the prompt is built from. Small and JSON-safe so the client can send it. */
export interface StoryRequestContext {
  intent: StoryIntent;
  city?: string;
  place: PlaceFacts;
  distanceMeters: number;
  /** Where the place is relative to where the walker is looking. */
  direction: RelDir | null;
  facingCompass: string | null;
  walkingCompass: string | null;
  speedKmh: number | null;
  nearby: NearbyPlace[];
  heardNames: string[];
  nextStopName: string | null;
  motion?: MotionEvent;
  localTime: string;
  style: StoryStyle;
}

export interface TextModelChoice {
  provider: string;
  model: string;
}

export interface VoiceChoice {
  provider: string;
  model?: string;
  voice: string;
  /** Speaking-style instructions for providers that support them. */
  instructions?: string;
}

/** Server → client stream events for /api/story. */
export type StoryEvent =
  | { type: 'meta'; provider: string; model: string; prompt: { system: string; user: string } }
  | { type: 'sentence'; text: string; ms: number }
  | { type: 'done'; ms: number; firstSentenceMs: number | null }
  | { type: 'error'; message: string };

export interface ProviderInfo {
  id: string;
  label: string;
  kind: 'text' | 'tts' | 'realtime';
  configured: boolean;
  models: string[];
  voices?: string[];
  defaultModel: string;
  defaultVoice?: string;
}
