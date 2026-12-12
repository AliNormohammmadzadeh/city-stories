import type { RoleModels, TextModelChoice } from '../../shared/types';
import { streamStory } from '../ai/api';
import { TemplateStoryGenerator } from './templateGenerator';
import type { StoryContext, StoryGenerator } from './types';

/**
 * Story from an AI text model via the server. If the server or provider
 * fails before the first sentence, falls back to the offline template so
 * the walker is never left in silence.
 */
export class RemoteStoryGenerator implements StoryGenerator {
  readonly id: string;
  private fallback = new TemplateStoryGenerator();

  constructor(
    private choice: () => TextModelChoice,
    private onError: (msg: string) => void = () => {},
    /** Per-part model choice for the orchestrator ("Auto"). */
    private models: () => RoleModels = () => ({}),
  ) {
    this.id = 'remote';
  }

  async *generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string> {
    // Send only what the prompt needs, not the whole location record.
    const { location: _location, ...context } = ctx;
    let spoke = false;
    try {
      for await (const e of streamStory(context, this.choice(), signal, this.models())) {
        if (e.type === 'sentence') {
          spoke = true;
          yield e.text;
        } else if (e.type === 'error') {
          throw new Error(e.message);
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      this.onError((err as Error).message);
      if (!spoke) yield* this.fallback.generate(ctx, signal);
    }
  }
}
