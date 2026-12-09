import { compassName } from '../geo/math';
import type { StoryContext, StoryGenerator } from './types';

/**
 * Stub generator: builds a short spoken story from the facts in
 * locations.json. No network or AI. Replace with an AI-backed generator later
 * by implementing StoryGenerator and registering it in story/index.ts.
 */
export class TemplateStoryGenerator implements StoryGenerator {
  readonly id = 'template';

  async *generate(ctx: StoryContext, signal: AbortSignal): AsyncIterable<string> {
    for (const sentence of buildSentences(ctx)) {
      if (signal.aborted) return;
      yield sentence;
    }
  }
}

export function buildSentences(ctx: StoryContext): string[] {
  const { location: loc } = ctx;
  const out: string[] = [];

  out.push(opening(ctx));
  if (loc.character) out.push(atmosphere(loc.character));
  out.push(...loc.facts);

  if (ctx.nextLocation) {
    out.push(`When you are ready, your next stop is ${ctx.nextLocation.name}.`);
  } else if (ctx.visitedIds.length > 0) {
    out.push('That was the last stop on this route. Thank you for walking with City Stories.');
  }
  return out.filter(Boolean);
}

function opening(ctx: StoryContext): string {
  const name = ctx.location.name;
  const first = ctx.visitedIds.length === 0;
  const where = (() => {
    switch (ctx.relativeDirection) {
      case 'ahead':
        return `Right in front of you is ${name}.`;
      case 'left':
        return `Look to your left. That is ${name}.`;
      case 'right':
        return `Look to your right. That is ${name}.`;
      case 'behind':
        return `Turn around for a moment. Behind you is ${name}.`;
      default:
        return `You are now at ${name}.`;
    }
  })();
  const facing = ctx.walkerHeading !== null ? ` You are facing ${compassName(ctx.walkerHeading)}.` : '';
  return (first ? 'Welcome to City Stories. ' : '') + where + (ctx.relativeDirection ? '' : facing);
}

function atmosphere(character: string): string {
  // "Open plaza, historic and democracy theme." -> lower-key spoken hint
  const first = character.split(/[.]/)[0].trim();
  return first ? `Take in the scene: ${first.charAt(0).toLowerCase()}${first.slice(1)}.` : '';
}
