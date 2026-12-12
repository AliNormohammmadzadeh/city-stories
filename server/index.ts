import { createServer } from 'node:http';
import { loadConfig, providerList } from './config';
import { createHandler } from './app';
import { Orchestrator } from './orchestrator/orchestrator';

// Load .env if present (Node 20.12+).
try {
  process.loadEnvFile?.('.env');
} catch {
  /* no .env: fine */
}

const cfg = loadConfig();
const orchestrator = Orchestrator.fromEnv(cfg);
const port = Number(process.env.PORT ?? 8787);
createServer(createHandler(cfg, { orchestrator })).listen(port, () => {
  const ready = providerList(cfg).filter((p) => p.configured).map((p) => `${p.kind}:${p.id}`);
  const o = orchestrator.describe();
  console.log(`City Stories API on http://localhost:${port}`);
  console.log(`Providers ready: ${ready.join(', ')}`);
  console.log(
    o.ready
      ? `Orchestrator: story=${o.roles.story.model} live=${o.roles.live.model} review=${o.roles.review.model} planner=${o.roles.planner.model} · language=${o.language} · places=${o.places.provider}`
      : 'Orchestrator: no ANTHROPIC_API_KEY, using offline template stories',
  );
});
