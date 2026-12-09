import { TemplateStoryGenerator } from './templateGenerator';
import type { StoryGenerator } from './types';

export type { StoryContext, StoryGenerator } from './types';

/**
 * Pick the story generator here. To plug in AI later, add a class that
 * implements StoryGenerator (e.g. calls your backend and streams sentences)
 * and return it from this function, or choose by an env variable.
 */
export function createStoryGenerator(): StoryGenerator {
  switch (import.meta.env.VITE_STORY_GENERATOR) {
    // case 'ai': return new AiStoryGenerator(import.meta.env.VITE_STORY_API_URL);
    default:
      return new TemplateStoryGenerator();
  }
}
