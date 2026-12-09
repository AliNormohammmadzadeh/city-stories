import { templateSentences } from '../../shared/template';
import type { StoryContext, StoryGenerator } from './types';

/** Offline generator: no server, no AI. Speaks the facts from locations.json. */
export class TemplateStoryGenerator implements StoryGenerator {
  readonly id = 'template';

  async *generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string> {
    for (const s of templateSentences(ctx)) {
      if (signal.aborted) return;
      yield s;
    }
  }
}
