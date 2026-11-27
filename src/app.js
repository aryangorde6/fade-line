// One image, many pipeline blocks: MODE picks which one this process runs.
import { existsSync } from 'node:fs';

if (existsSync('.env')) process.loadEnvFile('.env'); // local runs; Condense sets real env vars

const MODES = {
  sim: () => import('./modes/sim.js'),
  parser: () => import('./modes/parser.js'),
  zone: () => import('./modes/zone.js'),
  twin: () => import('./modes/twin.js'),
  rules: () => import('./modes/rules.js'),
  out: () => import('./modes/out.js'),
  web: () => import('./web/server.js'), // the backend, on Cloud Run
};

const mode = process.env.MODE;
if (!MODES[mode]) {
  console.error(`MODE must be one of: ${Object.keys(MODES).join(', ')} (got ${mode})`);
  process.exit(2);
}
await (await MODES[mode]()).run();
