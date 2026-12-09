import type { MarkedLocation } from '../locations/types';

/** Everything a story generator may use to tailor the story. */
export interface StoryContext {
  location: MarkedLocation;
  /** Meters from the walker to the place. */
  distanceMeters: number;
  /** Where the place is relative to where the walker is looking (or walking, if no compass). */
  relativeDirection: 'ahead' | 'right' | 'behind' | 'left' | null;
  /** Compass heading of the phone, degrees from north. */
  walkerHeading: number | null;
  /** Direction of travel, degrees from north. */
  walkerCourse: number | null;
  /** Ids of places already narrated in this walk, in order. */
  visitedIds: string[];
  /** Places still ahead in the route, if the locations have an order. */
  nextLocation: MarkedLocation | null;
  /** Language code. MVP is English only. */
  language: 'en';
  now: Date;
}

/**
 * Pluggable story source. Yields text in small pieces (sentences) so speech
 * can start before the whole story is ready. A future AI generator can stream
 * tokens from an API and yield each finished sentence.
 */
export interface StoryGenerator {
  readonly id: string;
  generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string>;
}
