import type { StoryRequestContext } from '../../shared/types';
import type { MarkedLocation } from '../locations/types';

/** Everything a story generator may use: the shared prompt context plus the full location record. */
export interface StoryContext extends StoryRequestContext {
  location: MarkedLocation;
}

/**
 * Pluggable story source. Yields text one sentence at a time so speech can
 * start before the whole story is ready.
 */
export interface StoryGenerator {
  readonly id: string;
  generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string>;
}
