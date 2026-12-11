import { readFileSync } from 'node:fs';
import type { PlaceFacts, StoryRequestContext } from '../shared/types';
import { loadConfig } from './config';
import { Orchestrator } from './orchestrator/orchestrator';

/**
 * Writes, fact-checks and caches the arrival story for every stop in a
 * locations file, so walkers get them instantly with no model call.
 *
 *   npm run pregenerate                         # public/locations.json, STORY_LANGUAGE
 *   npm run pregenerate -- --lang de --force    # German, rewrite even if cached
 *   npm run pregenerate -- --file my-route.json --tone historian --words 140
 */
try {
  process.loadEnvFile?.('.env');
} catch {
  /* no .env */
}

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const file = flag('file') ?? 'public/locations.json';
const tone = (flag('tone') ?? 'warm') as StoryRequestContext['style']['tone'];
const lengthWords = Number(flag('words') ?? 110);
const force = args.includes('--force');

const orch = Orchestrator.fromEnv(loadConfig());
if (!orch.ready) {
  console.error('Set ANTHROPIC_API_KEY in .env to pre-generate stories.');
  process.exit(1);
}
const language = flag('lang') ?? orch.cfg.language;

interface Loc extends PlaceFacts {
  order?: number;
}
const data = JSON.parse(readFileSync(file, 'utf8')) as { city?: string; locations: Loc[] };
const stops = [...data.locations].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

let failed = 0;
for (const [i, s] of stops.entries()) {
  const context: StoryRequestContext = {
    intent: 'arrival',
    city: data.city,
    place: { id: s.id, name: s.name, category: s.category, character: s.character, facts: s.facts ?? [], details: s.details },
    distanceMeters: 60,
    direction: null,
    facingCompass: null,
    walkingCompass: null,
    speedKmh: null,
    nearby: [],
    heardNames: stops.slice(0, i).map((x) => x.name),
    nextStopName: stops[i + 1]?.name ?? null,
    directionNeutral: true,
    localTime: '12:00',
    style: { tone, lengthWords },
  };
  try {
    const { story, cached, fromCache } = await orch.pregenerate(context, { language, force });
    const state = fromCache
      ? 'already cached'
      : cached
        ? `written by ${story.writer}, checked by ${story.reviewer}`
        : 'written but NOT cached (review failed)';
    console.log(`${String(i + 1).padStart(2)}. ${s.name}: ${state}${story.issues.length ? ` · ${story.issues.length} fix(es)` : ''}`);
    if (!cached) failed++;
  } catch (err) {
    failed++;
    console.error(`${String(i + 1).padStart(2)}. ${s.name}: failed: ${(err as Error).message}`);
  }
}
const c = orch.ledger.summary();
console.log(`\nCost this run: $${c.totalUsd.toFixed(4)}`);
for (const [model, b] of Object.entries(c.byModel)) {
  console.log(`  ${model}: ${b.calls} call(s), ${b.inputTokens} in / ${b.outputTokens} out tokens, $${b.usd.toFixed(4)}`);
}
process.exit(failed ? 1 : 0);
