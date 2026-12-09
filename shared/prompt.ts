import type { StoryRequestContext } from './types';

/**
 * Builds the system + user prompt for any text model. Place facts, nearby
 * places and the walker's movement are injected as a compact brief. Keep it
 * provider-neutral: every text adapter receives exactly these two strings.
 */
export const SYSTEM_PROMPT = `You are City Stories, a warm local guide speaking softly into a walker's ear through headphones.

Speak, don't write:
- Plain spoken English. Short sentences. No lists, headings, markdown, emojis or stage directions.
- Talk to the walker as "you". Sound like a friendly person, not an encyclopedia.
- Use the walker's position naturally: say where to look ("just ahead", "on your left") when it is given.

Stay truthful:
- Use only the facts in the brief. Do not invent dates, numbers, names or quotes.
- If the brief has few facts, describe what the walker can notice and why the place matters, without making things up.

Keep the walk going:
- When a next stop is given, end with one short sentence pointing the walker on.
- Never repeat stories about places the walker has already heard, but you may refer back to them.`;

const TONES: Record<StoryRequestContext['style']['tone'], string> = {
  warm: 'Warm and welcoming, with a little wonder.',
  playful: 'Playful and light, with a small joke where it fits.',
  historian: 'A knowledgeable historian, vivid but precise.',
  calm: 'Calm and unhurried, like a quiet audio guide.',
};

export function buildPrompt(ctx: StoryRequestContext): { system: string; user: string } {
  const p = ctx.place;
  const lines: string[] = [];

  lines.push(`Task: ${task(ctx)}`);
  lines.push(`Tone: ${TONES[ctx.style.tone]}`);
  lines.push('');
  lines.push(`Place: ${p.name}${ctx.city ? ` (${ctx.city})` : ''}`);
  if (p.category) lines.push(`Kind of place: ${p.category}`);
  if (p.character) lines.push(`Atmosphere: ${p.character}`);
  if (p.facts.length) {
    lines.push('Facts:');
    for (const f of p.facts) lines.push(`- ${f}`);
  }
  lines.push('');
  lines.push('Walker right now:');
  lines.push(`- ${Math.round(ctx.distanceMeters)} m from ${p.name}${ctx.direction ? `, which is ${dirPhrase(ctx.direction)}` : ''}`);
  if (ctx.facingCompass) lines.push(`- Looking ${ctx.facingCompass}`);
  if (ctx.walkingCompass) lines.push(`- Walking ${ctx.walkingCompass}${ctx.speedKmh !== null ? ` at ${ctx.speedKmh.toFixed(1)} km/h` : ''}`);
  lines.push(`- Local time ${ctx.localTime}`);
  if (ctx.motion) lines.push(`- Just now: ${ctx.motion.description}`);

  const near = ctx.nearby.filter((n) => n.name !== p.name).slice(0, 4);
  if (near.length) {
    lines.push('');
    lines.push('Other places nearby:');
    for (const n of near) {
      lines.push(`- ${n.name}: ${Math.round(n.distanceMeters)} m${n.direction ? `, ${dirPhrase(n.direction)}` : ''}${n.heard ? ' (already heard)' : ''}`);
    }
  }
  if (ctx.heardNames.length) lines.push(`Already heard: ${ctx.heardNames.join(', ')}`);
  if (ctx.nextStopName) lines.push(`Next stop on the route: ${ctx.nextStopName}`);
  else if (ctx.intent === 'arrival') lines.push('This is the last stop of the route: close warmly.');

  return { system: SYSTEM_PROMPT, user: lines.join('\n') };
}

function task(ctx: StoryRequestContext): string {
  switch (ctx.intent) {
    case 'arrival':
      return `The walker has just arrived. Tell the story of this place in about ${ctx.style.lengthWords} words.`;
    case 'motion':
      return 'The walker just changed direction. React in one or two short sentences (under 35 words): acknowledge the change and point out what is now ahead or which way to go.';
    case 'teaser':
      return 'The walker is approaching. Give a one-sentence teaser (under 25 words) to draw them closer, without telling the full story.';
  }
}

function dirPhrase(d: NonNullable<StoryRequestContext['direction']>): string {
  return { ahead: 'straight ahead of them', right: 'on their right', left: 'on their left', behind: 'behind them' }[d];
}
