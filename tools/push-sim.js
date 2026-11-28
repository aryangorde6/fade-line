// Dev check only, NOT the pipeline: runs the demo scenario through the same
// stage functions in-process (parser → zone → twin → rules) and POSTs packets,
// brake states and alerts straight to the backend, skipping Kafka and Condense.
// Use it to see the backend and screen work before the pipeline is up.
//   node tools/push-sim.js                 (INGEST_URL, INGEST_TOKEN from .env)
//   SPEEDUP=20 INGEST_URL=http://127.0.0.1:8787 node tools/push-sim.js
import { existsSync, readFileSync } from 'node:fs';
import { loadCorridor } from '../src/corridor/corridor.js';
import { scenario, backdatedStart } from '../src/sim/scenario.js';
import { parseRecord } from '../src/pipeline/parse.js';
import { zoneEvent } from '../src/pipeline/zone.js';
import { createTwin, loadFleet } from '../src/pipeline/twin.js';
import { loadRules, createRules } from '../src/pipeline/rules.js';
import { postRecords } from '../src/pipeline/out.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const { INGEST_URL, INGEST_TOKEN } = process.env;
if (!INGEST_URL || !INGEST_TOKEN) throw new Error('INGEST_URL and INGEST_TOKEN must be set');
const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const spec = read('../data/corridor.json');
const corridor = loadCorridor(spec);
const fleet = loadFleet(read('../data/fleet.json'));
const plan = read('../config/demo.json');
const twin = createTwin({ corridor, fleet });
const rules = createRules(loadRules(read('../config/rules.json')), { corridorLengthM: corridor.length_m });
const speedup = Math.max(1, Number(process.env.SPEEDUP ?? 20));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const duration = scenario(corridor, plan, fleet, { startMs: 0, tunnels: spec.tunnels }).at(-1).event_ts;
const played = Date.now();
const start = backdatedStart(duration, speedup, played);
let n = 0;
for (const { line, event_ts } of scenario(corridor, plan, fleet, { startMs: start, tunnels: spec.tunnels })) {
  const wait = played + (event_ts - start) / speedup - Date.now();
  if (wait > 0) await sleep(wait);
  const now = Date.now();
  const records = [];
  for (const r of parseRecord({ topic: 'push-sim', partition: 0, offset: String(n++), timestamp: String(now), value: JSON.stringify({ body: line, sent_ts: now }) }, now)) {
    if (r.dest !== 'events') continue;
    records.push({ kind: 'event', key: r.key, value: r.value });
    const s = twin.apply(zoneEvent(corridor, r.value));
    if (!s) continue;
    records.push({ kind: 'state', key: s.device_id, value: s });
    for (const a of rules.apply(s)) records.push({ kind: a.audience === 'police' ? 'police' : 'alert', key: a.device_id, value: a });
  }
  if (records.length) await postRecords(INGEST_URL, INGEST_TOKEN, records);
  if (n % 20 === 0) console.log(`#${n} packets`);
}
console.log(`done: ${n} packets`);
