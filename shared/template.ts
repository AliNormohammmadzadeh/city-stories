import { selectDetails, storyDepth } from './details';
import type { RelDir, StoryRequestContext } from './types';

/** No-AI story: speaks the facts with a direction-aware opening. Used offline, in tests and as a fallback. */
export function templateSentences(c: StoryRequestContext): string[] {
  const p = c.place;
  if (c.intent === 'motion') {
    const out = [`${capitalize(c.motion?.description ?? 'you changed direction')}.`];
    if (c.motion?.towards) out.push(`Keep going and you will reach it in about ${Math.round(c.distanceMeters / 10) * 10} metres.`);
    else if (c.nextStopName) out.push(`Your next stop is ${c.nextStopName}.`);
    return out;
  }
  if (c.intent === 'teaser') return [`${p.name} is coming up, about ${Math.round(c.distanceMeters / 10) * 10} metres away.`];
  if (c.intent === 'wrap-up') {
    return [c.nextStopName ? `We'll leave ${p.name} there. On to ${c.nextStopName}.` : `We'll leave ${p.name} there.`];
  }

  const depth = storyDepth(c);
  const sel = selectDetails(p.details, depth, c.walkerIntent?.focus);
  const pick = (n: number) => sel.sections.flatMap((s) => s.items.slice(0, n));

  if (c.intent === 'deep-dive') {
    const more = pick(3).filter((s) => !p.facts.includes(s));
    return [`Since you're taking your time at ${p.name}, here is a little more.`, ...(more.length ? more : p.facts.slice(-1))];
  }

  const out: string[] = [];
  if (!c.directionNeutral) out.push((c.heardNames.length === 0 ? 'Welcome to City Stories. ' : '') + orientationLine(p.name, c.direction));
  if (depth === 'brief') {
    out.push(sel.summary ?? p.facts[0] ?? `This is ${p.name}.`);
    const one = pick(1)[0];
    if (one) out.push(one);
  } else {
    const mood = p.character?.split('.')[0].trim();
    if (mood) out.push(`Take in the scene: ${mood.charAt(0).toLowerCase()}${mood.slice(1)}.`);
    out.push(...p.facts);
    const look = sel.sections.find((s) => s.section === 'lookFor')?.items[0];
    if (look) out.push(`Look for this: ${look.charAt(0).toLowerCase()}${look.slice(1)}`);
  }
  out.push(
    c.nextStopName
      ? `When you are ready, your next stop is ${c.nextStopName}.`
      : 'That was the last stop on this route. Thank you for walking with City Stories.',
  );
  return out;
}

/** "Look to your left. That is X." Also used on arrival in front of a story generated in advance. */
export function orientationLine(name: string, dir: RelDir | null): string {
  if (!dir) return `You are now at ${name}.`;
  return {
    ahead: `Right in front of you is ${name}.`,
    left: `Look to your left. That is ${name}.`,
    right: `Look to your right. That is ${name}.`,
    behind: `Turn around for a moment. Behind you is ${name}.`,
  }[dir];
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
