import type { PlaceDetails } from '../../shared/types';

/** A place the walker can discover. Loaded from public/locations.json. */
export interface MarkedLocation {
  id: string;
  name: string;
  lat: number;
  lng: number;
  /** Story triggers when the walker is within this distance. */
  radiusMeters: number;
  /** Position in the suggested walking route, if any. */
  order?: number;
  category?: string;
  /** Mood of the place, useful as a hint for narration style. */
  character?: string;
  /** Short factual statements the story generator can use. */
  facts: string[];
  /** Web pages with more material (for later crawling / AI grounding). */
  sources?: string[];
  tags?: string[];
  /** Researched background: timeline, architecture, people, stories, what to look for. */
  details?: PlaceDetails;
}
