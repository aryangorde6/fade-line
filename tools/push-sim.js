// Dev check only, NOT the pipeline: plays the simulator through the parser
// in-process and POSTs straight to the backend, skipping Kafka and Condense.
// Use it to see the backend and page work before the pipeline is up.
//   node tools/push-sim.js            (INGEST_URL, INGEST_TOKEN from .env)
//   SPEEDUP=20 SIM_SPEED_KMH=40 node tools/push-sim.js
import { existsSync, readFileSync } from 'node:fs';
import { loadCorridor } from '../src/corridor/corridor.js';
import { drive } from '../src/sim/truck.js';
import { parseRecord } from '../src/pipeline/parse.js';
import { postRecords } from '../src/pipeline/out.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const { INGEST_URL, INGEST_TOKEN } = process.env;
if (!INGEST_URL || !INGEST_TOKEN) throw new Error('INGEST_URL and INGEST_TOKEN must be set');
const speedup = Math.max(1, Number(process.env.SPEEDUP ?? 20));
const corridor = loadCorridor(JSON.parse(readFileSync(new URL('../data/corridor.json', import.meta.url))));
const truck = { imei: process.env.SIM_IMEI ?? '860000000000017', reg_no: process.env.SIM_REG ?? 'MH00AA0001' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const start = Date.now();
let n = 0;
for (const { line, event_ts } of drive(corridor, truck, { startMs: start, cadenceS: 10, speedKmh: Number(process.env.SIM_SPEED_KMH ?? 40) })) {
  const wait = start + (event_ts - start) / speedup - Date.now();
  if (wait > 0) await sleep(wait);
  const now = Math.max(Date.now(), event_ts);
  const out = parseRecord({ topic: 'push-sim', partition: 0, offset: String(n++), timestamp: String(now), value: JSON.stringify({ body: line, sent_ts: now }) }, now);
  const records = out.filter((r) => r.dest === 'events').map((r) => ({ kind: 'event', key: r.key, value: r.value }));
  const r = await postRecords(INGEST_URL, INGEST_TOKEN, records);
  console.log(`#${n} accepted ${r.accepted}`);
}
