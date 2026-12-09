import type { StoryRequestContext } from './types';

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

  const where = {
    ahead: `Right in front of you is ${p.name}.`,
    left: `Look to your left. That is ${p.name}.`,
    right: `Look to your right. That is ${p.name}.`,
    behind: `Turn around for a moment. Behind you is ${p.name}.`,
  };
  const out: string[] = [];
  out.push((c.heardNames.length === 0 ? 'Welcome to City Stories. ' : '') + (c.direction ? where[c.direction] : `You are now at ${p.name}.`));
  const mood = p.character?.split('.')[0].trim();
  if (mood) out.push(`Take in the scene: ${mood.charAt(0).toLowerCase()}${mood.slice(1)}.`);
  out.push(...p.facts);
  out.push(
    c.nextStopName
      ? `When you are ready, your next stop is ${c.nextStopName}.`
      : 'That was the last stop on this route. Thank you for walking with City Stories.',
  );
  return out;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
