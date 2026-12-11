import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { storyDepth } from '../../shared/details';
import type { StoryRequestContext } from '../../shared/types';

export interface CachedStory {
  key: string;
  placeId: string;
  placeName: string;
  language: string;
  /** Model that wrote it and model that fact-checked / translated it. */
  writer: string;
  reviewer: string | null;
  text: string;
  sentences: string[];
  /** What the review pass changed or flagged. */
  issues: string[];
  createdAt: string;
}

/**
 * Finished, fact-checked stop stories. Only direction-neutral arrival
 * stories are cached: anything about where the walker stands is added live.
 * The key covers everything that changes the story (facts, tone, length,
 * depth, next stop, language, writer model), so editing a stop's facts or
 * switching models makes a fresh one.
 */
export function storyCacheKey(ctx: StoryRequestContext, language: string, writer: string): string {
  const material = {
    v: 1,
    place: ctx.place,
    city: ctx.city ?? null,
    tone: ctx.style.tone,
    lengthWords: ctx.style.lengthWords,
    depth: storyDepth(ctx),
    focus: ctx.walkerIntent?.focus ?? null,
    next: ctx.nextStopName,
    language,
    writer,
  };
  return createHash('sha256').update(JSON.stringify(material)).digest('hex').slice(0, 32);
}

/** In memory, mirrored to STORY_CACHE_DIR (default ./story-cache) so it survives restarts. */
export class StoryCache {
  private mem = new Map<string, CachedStory>();
  private readonly dir: string | null;

  constructor(dir: string | null = process.env.STORY_CACHE_DIR ?? 'story-cache') {
    this.dir = dir && dir !== 'off' ? resolve(dir) : null;
  }

  get(key: string): CachedStory | undefined {
    const hit = this.mem.get(key);
    if (hit || !this.dir) return hit;
    const file = join(this.dir, `${key}.json`);
    if (!existsSync(file)) return undefined;
    try {
      const story = JSON.parse(readFileSync(file, 'utf8')) as CachedStory;
      this.mem.set(key, story);
      return story;
    } catch {
      return undefined;
    }
  }

  set(story: CachedStory): void {
    this.mem.set(story.key, story);
    if (!this.dir) return;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, `${story.key}.json`), JSON.stringify(story, null, 2));
  }

  get size(): number {
    return this.mem.size;
  }
}
