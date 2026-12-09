import type { DetailSection, PlaceDetails, StoryDepth, StoryRequestContext } from './types';

/** Default sections per kind of story, most useful first. */
const BASE_FOCUS: Record<StoryDepth, DetailSection[]> = {
  brief: ['highlights', 'lookFor'],
  standard: ['highlights', 'stories', 'lookFor', 'timeline'],
  deep: ['stories', 'people', 'architecture', 'timeline', 'lookFor', 'highlights'],
};

const BUDGET: Record<StoryDepth, { sections: number; items: number }> = {
  brief: { sections: 2, items: 2 },
  standard: { sections: 3, items: 3 },
  deep: { sections: 6, items: 6 },
};

export const DEPTH_LENGTH_FACTOR: Record<StoryDepth, number> = { brief: 0.5, standard: 1, deep: 1.6 };

export interface SelectedDetails {
  summary?: string;
  sections: { section: DetailSection; label: string; items: string[] }[];
}

const LABELS: Record<DetailSection, string> = {
  timeline: 'Timeline',
  architecture: 'Architecture',
  people: 'People',
  stories: 'Stories and legends',
  highlights: 'Highlights',
  lookFor: 'Things the walker can spot from here',
  practical: 'Practical',
};

/**
 * Picks the parts of a sight's background that fit this moment. A hurried
 * walker gets two highlights; someone lingering gets the stories, people and
 * architecture. The walker's own focus (from the intent engine) goes first.
 */
export function selectDetails(d: PlaceDetails | undefined, depth: StoryDepth, focus: DetailSection[] = []): SelectedDetails {
  if (!d) return { sections: [] };
  const order = [...new Set([...focus, ...BASE_FOCUS[depth]])];
  const budget = BUDGET[depth];
  const sections: SelectedDetails['sections'] = [];
  for (const section of order) {
    if (sections.length >= budget.sections) break;
    const items = sectionItems(d, section).slice(0, budget.items);
    if (items.length) sections.push({ section, label: LABELS[section], items });
  }
  return { summary: d.summary, sections };
}

function sectionItems(d: PlaceDetails, s: DetailSection): string[] {
  switch (s) {
    case 'timeline':
      return (d.timeline ?? []).map((e) => (e.year ? `${e.year}: ${e.event}` : e.event));
    case 'practical': {
      const p = d.practical;
      if (!p) return [];
      return [p.visitMinutes ? `Allow about ${p.visitMinutes} minutes.` : '', p.notes ?? ''].filter(Boolean);
    }
    default:
      return d[s] ?? [];
  }
}

/** How deep this story should go, from the walker's intent (standard if unknown). */
export function storyDepth(ctx: StoryRequestContext): StoryDepth {
  if (ctx.intent === 'deep-dive') return 'deep';
  return ctx.walkerIntent?.depth ?? 'standard';
}

export function storyLength(ctx: StoryRequestContext): number {
  return Math.round((ctx.style.lengthWords * DEPTH_LENGTH_FACTOR[storyDepth(ctx)]) / 10) * 10;
}
