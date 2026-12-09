import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildPrompt } from '../shared/prompt';
import { toSentences } from '../shared/sentences';
import { offset } from '../src/geo/math';
import { emptyState } from '../src/geo/types';
import { parseLocations } from '../src/locations/loader';
import { ProximityEngine } from '../src/proximity/engine';
import { buildStoryContext } from '../src/story/context';
import { TemplateStoryGenerator } from '../src/story/templateGenerator';
import type { StoryContext } from '../src/story/types';

const locations = parseLocations(JSON.parse(readFileSync('public/locations.json', 'utf8')));
const engine = new ProximityEngine(locations);
const style = { tone: 'warm' as const, lengthWords: 110 };

/** Walker standing 20 m south of a place, looking in `heading`. */
function ctxAt(id: string, heading: number, heardIds: string[] = []): StoryContext {
  const loc = locations.find((l) => l.id === id)!;
  const position = offset(loc, 20, 180);
  const nearby = engine.nearby(position);
  return buildStoryContext({
    target: nearby.find((n) => n.location.id === id)!,
    intent: 'arrival',
    walker: { ...emptyState(), position, heading, course: heading, speed: 1.2, accuracy: 5 },
    nearby,
    locations,
    heardIds,
    style,
    city: 'Frankfurt am Main',
    now: new Date('2026-12-09T15:30:00'),
  });
}

async function collect(c: StoryContext): Promise<string[]> {
  const out: string[] = [];
  for await (const s of new TemplateStoryGenerator().generate(c, new AbortController().signal)) out.push(s);
  return out;
}

describe('story context', () => {
  it('knows where the place is relative to where you look', () => {
    expect(ctxAt('roemerberg', 0).direction).toBe('ahead'); // place is north, looking north
    expect(ctxAt('roemerberg', 90).direction).toBe('left'); // looking east, place is north
    expect(ctxAt('roemerberg', 180).direction).toBe('behind');
  });

  it('lists nearby places with distance and marks heard ones', () => {
    const c = ctxAt('roemerberg', 0, ['alte-nikolaikirche']);
    const nik = c.nearby.find((n) => n.name.startsWith('Old St. Nicholas'))!;
    expect(nik.heard).toBe(true);
    expect(nik.distanceMeters).toBeGreaterThan(50);
    expect(c.nearby.some((n) => n.name === c.place.name)).toBe(false);
    expect(c.nextStopName).toBe('Historical Museum (Historisches Museum)'); // 6 already heard, so 7 is next
  });
});

describe('prompt', () => {
  it('injects place facts, walker position, nearby places and the next stop', () => {
    const { system, user } = buildPrompt(ctxAt('paulskirche', 90));
    expect(system).toMatch(/Use only the facts/);
    expect(user).toMatch(/Place: St\. Paul's Church \(Paulskirche\) \(Frankfurt am Main\)/);
    expect(user).toMatch(/In 1848 the Paulskirche hosted/);
    expect(user).toMatch(/on their left/);
    expect(user).toMatch(/Other places nearby:\n- Römer and Römerberg: \d+ m/);
    expect(user).toMatch(/Next stop on the route: Frankfurt Cathedral/);
    expect(user).toMatch(/about 110 words/);
  });

  it('asks for a short reaction on a direction change', () => {
    const c = { ...ctxAt('kaiserdom', 0), intent: 'motion' as const, motion: { kind: 'turned' as const, description: 'turned right' } };
    const { user } = buildPrompt(c);
    expect(user).toMatch(/changed direction/);
    expect(user).toMatch(/Just now: turned right/);
  });
});

describe('template generator', () => {
  it('opens with direction, tells facts and points to the next stop', async () => {
    const s = await collect(ctxAt('kleinmarkthalle', 90));
    expect(s[0]).toMatch(/Welcome to City Stories\. Look to your left\. That is Kleinmarkthalle/);
    expect(s).toContain(locations[0].facts[0]);
    expect(s.at(-1)).toMatch(/next stop is St\. Paul's Church/);
  });

  it('closes the route at the last stop', async () => {
    const heard = locations.slice(0, 7).map((l) => l.id);
    const s = await collect(ctxAt('eiserner-steg', 0, heard));
    expect(s.at(-1)).toMatch(/last stop/);
  });
});

describe('sentence splitter', () => {
  async function* chunks(parts: string[]) {
    for (const p of parts) yield p;
  }
  it('cuts streamed text into whole sentences, keeping abbreviations', async () => {
    const out: string[] = [];
    for await (const s of toSentences(chunks(['You are near St. Paul', "'s Church. In 1848 it hosted ", 'a parliament! Look up', ' at the tower.']))) out.push(s);
    expect(out).toEqual(["You are near St. Paul's Church.", 'In 1848 it hosted a parliament!', 'Look up at the tower.']);
  });
});
