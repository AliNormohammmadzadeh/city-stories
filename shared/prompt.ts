import { selectDetails, storyDepth, storyLength } from './details';
import type { StoryRequestContext, WalkerIntent } from './types';

/**
 * Builds the system + user prompt for any text model. Place facts, the
 * sight's background (picked to fit the moment), nearby places, the walker's
 * movement and what they seem to want are injected as a compact brief. Keep
 * it provider-neutral: every text adapter receives exactly these two strings.
 */
export const SYSTEM_PROMPT = `You are City Stories, a warm local guide speaking softly into a walker's ear through headphones.

Speak, don't write:
- Plain spoken English. Short sentences. No lists, headings, markdown, emojis or stage directions.
- Talk to the walker as "you". Sound like a friendly person, not an encyclopedia.
- Use the walker's position naturally: say where to look ("just ahead", "on your left") when it is given.

Fit the moment:
- The brief says what the walker seems to want right now (in a hurry, lingering, looking at something, heading somewhere). Shape the story around that.
- Pick the few best details for this moment. You don't have to use everything in the brief.

Stay truthful:
- Use only the facts and background in the brief. Do not invent dates, numbers, names or quotes.
- Tell legends as legends ("people say", "the story goes").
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
  const short = ctx.intent === 'motion' || ctx.intent === 'teaser' || ctx.intent === 'wrap-up';

  lines.push(`Task: ${task(ctx)}`);
  lines.push(`Tone: ${TONES[ctx.style.tone]}`);
  if (ctx.directionNeutral) {
    lines.push('Do not say where the place is relative to the walker (left, right, ahead, behind): the app adds that line on arrival.');
  }
  lines.push('');
  lines.push(`Place: ${p.name}${ctx.city ? ` (${ctx.city})` : ''}`);
  if (p.category) lines.push(`Kind of place: ${p.category}`);
  if (p.character) lines.push(`Atmosphere: ${p.character}`);
  if (p.facts.length && !short) {
    lines.push(ctx.intent === 'deep-dive' ? 'Facts the walker has already heard (do not repeat them):' : 'Facts:');
    for (const f of p.facts) lines.push(`- ${f}`);
  }
  if (!short) {
    const sel = selectDetails(p.details, storyDepth(ctx), ctx.walkerIntent?.focus);
    if (sel.summary) lines.push(`In short: ${sel.summary}`);
    for (const s of sel.sections) {
      lines.push(`${s.label}:`);
      for (const it of s.items) lines.push(`- ${it}`);
    }
  }

  lines.push('');
  lines.push('Walker right now:');
  if (ctx.directionNeutral) lines.push(`- About ${Math.round(ctx.distanceMeters / 10) * 10} m away and approaching`);
  else lines.push(`- ${Math.round(ctx.distanceMeters)} m from ${p.name}${ctx.direction ? `, which is ${dirPhrase(ctx.direction)}` : ''}`);
  if (ctx.facingCompass && !ctx.directionNeutral) lines.push(`- Looking ${ctx.facingCompass}`);
  if (ctx.walkingCompass) lines.push(`- Walking ${ctx.walkingCompass}${ctx.speedKmh !== null ? ` at ${ctx.speedKmh.toFixed(1)} km/h` : ''}`);
  lines.push(`- Local time ${ctx.localTime}`);
  if (ctx.motion) lines.push(`- Just now: ${ctx.motion.description}`);

  if (ctx.walkerIntent) {
    lines.push('');
    lines.push('What the walker seems to want:');
    for (const l of intentLines(ctx.walkerIntent, p.name)) lines.push(`- ${l}`);
  }

  const near = ctx.nearby.filter((n) => n.name !== p.name).slice(0, 4);
  if (near.length) {
    lines.push('');
    lines.push('Other places nearby:');
    for (const n of near) {
      lines.push(`- ${n.name}: ${Math.round(n.distanceMeters)} m${n.direction && !ctx.directionNeutral ? `, ${dirPhrase(n.direction)}` : ''}${n.heard ? ' (already heard)' : ''}`);
    }
  }
  if (ctx.heardNames.length) lines.push(`Already heard: ${ctx.heardNames.join(', ')}`);
  if (ctx.nextStopName) lines.push(`Next stop on the route: ${ctx.nextStopName}`);
  else if (ctx.intent === 'arrival') lines.push('This is the last stop of the route: close warmly.');

  return { system: SYSTEM_PROMPT, user: lines.join('\n') };
}

function task(ctx: StoryRequestContext): string {
  const words = storyLength(ctx);
  switch (ctx.intent) {
    case 'arrival':
      return ctx.directionNeutral
        ? `The walker is about to arrive. Tell the story of this place in about ${words} words. It will start playing the moment they arrive.`
        : `The walker has just arrived. Tell the story of this place in about ${words} words.`;
    case 'deep-dive':
      return `The walker has heard the main story and is still here, taking their time. Go deeper in about ${words} words: stories, people, details to look at. Do not repeat what they already heard.`;
    case 'wrap-up':
      return 'The walker is walking away while this place\'s story was still playing. Close it in one short, friendly sentence (under 20 words). Do not start a new topic.';
    case 'motion':
      return 'The walker just changed direction. React in one or two short sentences (under 35 words): acknowledge the change and point out what is now ahead or which way to go.';
    case 'teaser':
      return 'The walker is approaching. Give a one-sentence teaser (under 25 words) to draw them closer, without telling the full story.';
  }
}

const MODE_HINT: Record<WalkerIntent['mode'], string> = {
  'heading-to': 'They are walking with purpose towards a place.',
  exploring: 'They are wandering and exploring, not following the route closely.',
  lingering: 'They have stopped to take the place in: you can slow down and point out details to look at.',
  hurrying: 'They are walking fast: keep it short and lead with the single most striking thing.',
  standing: 'They are standing still.',
  'turning-back': 'They just turned back: they may have missed something or changed their mind.',
};

function intentLines(w: WalkerIntent, placeName: string): string[] {
  const out = [w.summary, MODE_HINT[w.mode]];
  if (w.lookingAt === placeName) out.push('They are looking right at it: start with what they can see.');
  else if (w.lookingAt) out.push(`They keep looking towards ${w.lookingAt}.`);
  if (w.interests.length) out.push(`They have spent most time at: ${w.interests.join(', ')}. Lean towards that where it fits.`);
  return out;
}

function dirPhrase(d: NonNullable<StoryRequestContext['direction']>): string {
  return { ahead: 'straight ahead of them', right: 'on their right', left: 'on their left', behind: 'behind them' }[d];
}
