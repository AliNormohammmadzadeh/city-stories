/** Shared between the browser app and the server. */

export type RelDir = 'ahead' | 'right' | 'behind' | 'left';

/** Researched background on a sight. Every field is optional; prompts pick sections by what the walker needs. */
export interface PlaceDetails {
  /** One or two sentences: what this place is. */
  summary?: string;
  timeline?: { year: string; event: string }[];
  architecture?: string[];
  people?: string[];
  /** Anecdotes and legends, clearly worded as such when not certain. */
  stories?: string[];
  highlights?: string[];
  /** Things the walker can spot from where they stand. */
  lookFor?: string[];
  practical?: { visitMinutes?: number; notes?: string };
  /** Where the material came from and known conflicts between sources. */
  sourceNotes?: string;
}

export type DetailSection = 'timeline' | 'architecture' | 'people' | 'stories' | 'highlights' | 'lookFor' | 'practical';

export interface PlaceFacts {
  id: string;
  name: string;
  category?: string;
  character?: string;
  facts: string[];
  details?: PlaceDetails;
}

/** How the walker is moving right now, as the intent engine reads it. */
export type WalkerMode = 'heading-to' | 'exploring' | 'lingering' | 'hurrying' | 'standing' | 'turning-back';

export type StoryDepth = 'brief' | 'standard' | 'deep';

/**
 * Our best guess at what the walker wants right now, worked out from how they
 * move, where they look and what they skipped or replayed. Injected into every
 * prompt so the story fits the moment.
 */
export interface WalkerIntent {
  mode: WalkerMode;
  /** One plain sentence for the prompt and the debug panel. */
  summary: string;
  likelyDestination?: { name: string; probability: number; etaSeconds: number | null };
  /** Place the walker has been facing while standing. */
  lookingAt?: string;
  depth: StoryDepth;
  /** Detail sections to draw from, most wanted first. */
  focus: DetailSection[];
  /** Kinds of places they have spent the most time at, e.g. "church". */
  interests: string[];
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
  | 'teaser'
  /** More about a place the walker is lingering at after its story. */
  | 'deep-dive'
  /** The walker left mid-story: close in one sentence. */
  | 'wrap-up';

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
  /** What the walker seems to want right now. */
  walkerIntent?: WalkerIntent;
  /** Story generated ahead of arrival: don't say where the place is, the app adds that on arrival. */
  directionNeutral?: boolean;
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

/** The jobs the orchestrator gives to a model. */
export type OrchestratorRole = 'story' | 'live' | 'review' | 'planner';

/** Per-part model choice from the app's Settings. Missing parts use the server's defaults. */
export type RoleModels = Partial<Record<OrchestratorRole, string>>;

/** API keys entered in the app for testing. Kept on the device; sent per request, never stored on the server. */
export interface ClientKeys {
  anthropic?: string;
  openai?: string;
  gemini?: string;
  elevenlabs?: string;
  google?: string;
}

/** GET /api/orchestrator */
export interface OrchestratorInfo {
  ready: boolean;
  mode: 'ai' | 'offline-template';
  language: string;
  roles: Record<OrchestratorRole, { model: string; effort: string; maxTokens: number }>;
  /** Models each part can be switched to, from every text provider. */
  modelOptions: { model: string; provider: 'anthropic' | 'openai' | 'gemini' }[];
  places: { provider: 'osm' | 'google'; routes: 'google' | 'estimate' };
  narration: { provider: string; fallback: string };
  /** Which keys the server has in its own .env. */
  serverKeys: { anthropic: boolean; openai: boolean; gemini: boolean; elevenlabs: boolean; google: boolean };
  cachedStories: number;
}
