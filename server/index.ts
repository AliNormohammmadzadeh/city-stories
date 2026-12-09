import { createServer } from 'node:http';
import { loadConfig, providerList } from './config';
import { createHandler } from './app';

// Load .env if present (Node 20.12+).
try {
  process.loadEnvFile?.('.env');
} catch {
  /* no .env: fine */
}

const cfg = loadConfig();
const port = Number(process.env.PORT ?? 8787);
createServer(createHandler(cfg)).listen(port, () => {
  const ready = providerList(cfg).filter((p) => p.configured).map((p) => `${p.kind}:${p.id}`);
  console.log(`City Stories API on http://localhost:${port}`);
  console.log(`Providers ready: ${ready.join(', ')}`);
});
