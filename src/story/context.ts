import type { MotionEvent, StoryIntent, StoryStyle, WalkerIntent } from '../../shared/types';
import { compassName, relativeDirection } from '../geo/math';
import type { WalkerState } from '../geo/types';
import type { MarkedLocation } from '../locations/types';
import type { NearbyLocation } from '../proximity/engine';
import type { StoryContext } from './types';

export interface ContextInput {
  target: NearbyLocation;
  intent: StoryIntent;
  walker: WalkerState;
  /** All places sorted by distance from the walker. */
  nearby: NearbyLocation[];
  locations: MarkedLocation[];
  heardIds: readonly string[];
  style: StoryStyle;
  city?: string;
  motion?: MotionEvent;
  walkerIntent?: WalkerIntent;
  /** Generated ahead of arrival, so leave out "on your left" and similar. */
  directionNeutral?: boolean;
  now?: Date;
}

/** Builds the story context: the target place, where it is relative to the walker, and what else is around. */
export function buildStoryContext(i: ContextInput): StoryContext {
  const w = i.walker;
  const facing = w.heading ?? w.course;
  const heard = new Set(i.heardIds);
  const loc = i.target.location;
  const route = i.locations.filter((l) => l.order !== undefined).sort((a, b) => a.order! - b.order!);
  const next =
    loc.order !== undefined ? route.find((l) => l.order! > loc.order! && !heard.has(l.id) && l.id !== loc.id) ?? null : null;
  return {
    location: loc,
    intent: i.intent,
    city: i.city,
    place: { id: loc.id, name: loc.name, category: loc.category, character: loc.character, facts: loc.facts, details: loc.details },
    distanceMeters: i.target.distance,
    direction: facing === null ? null : relativeDirection(facing, i.target.bearing),
    facingCompass: w.heading === null ? null : compassName(w.heading),
    walkingCompass: w.course === null ? null : compassName(w.course),
    speedKmh: w.speed === null ? null : w.speed * 3.6,
    nearby: i.nearby
      .filter((n) => n.location.id !== loc.id && n.distance < 400)
      .slice(0, 5)
      .map((n) => ({
        name: n.location.name,
        distanceMeters: Math.round(n.distance),
        direction: facing === null ? null : relativeDirection(facing, n.bearing),
        heard: heard.has(n.location.id),
      })),
    heardNames: i.locations.filter((l) => heard.has(l.id) && l.id !== loc.id).map((l) => l.name),
    nextStopName: next?.name ?? null,
    motion: i.motion,
    walkerIntent: i.walkerIntent,
    directionNeutral: i.directionNeutral || undefined,
    localTime: (i.now ?? new Date()).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
    style: i.style,
  };
}
