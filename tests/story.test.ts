import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseLocations } from '../src/locations/loader';
import { TemplateStoryGenerator } from '../src/story/templateGenerator';
import type { StoryContext } from '../src/story/types';

const locations = parseLocations(JSON.parse(readFileSync('public/locations.json', 'utf8')));

const ctx = (over: Partial<StoryContext> = {}): StoryContext => ({
  location: locations[0],
  distanceMeters: 20,
  relativeDirection: 'left',
  walkerHeading: 90,
  walkerCourse: 90,
  visitedIds: [],
  nextLocation: locations[1],
  language: 'en',
  now: new Date(),
  ...over,
});

async function collect(c: StoryContext): Promise<string[]> {
  const out: string[] = [];
  for await (const s of new TemplateStoryGenerator().generate(c, new AbortController().signal)) out.push(s);
  return out;
}

describe('TemplateStoryGenerator', () => {
  it('opens with direction, tells facts and points to the next stop', async () => {
    const s = await collect(ctx());
    expect(s[0]).toMatch(/Look to your left\. That is Kleinmarkthalle/);
    expect(s).toContain(locations[0].facts[0]);
    expect(s.at(-1)).toMatch(/next stop is St\. Paul's Church/);
  });

  it('closes the route at the last stop', async () => {
    const s = await collect(ctx({ location: locations[7], nextLocation: null, visitedIds: ['a'] }));
    expect(s.at(-1)).toMatch(/last stop/);
  });
});
