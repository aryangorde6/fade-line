// Dev check only, NOT the pipeline: runs the demo scenario through the same
// stage functions in-process (parser → zone → twin → rules) and POSTs packets,
// brake states and alerts straight to the backend, skipping Kafka and Condense.
// Use it to see the backend and screen work before the pipeline is up.
//   node tools/push-sim.js                 (INGEST_URL, INGEST_TOKEN from .env)
//   SPEEDUP=20 INGEST_URL=http://127.0.0.1:8787 node tools/push-sim.js
//   KILL_TWIN_AT_S=400 KILL_DOWN_S=60 …     (rehearse the kill test: the twin
//   stops 400 s of event time into the run, its input piles up for 60 s, then a
//   new twin replays everything from the start, as MODE=twin does on Kafka)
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
let twin = createTwin({ corridor, fleet, runId: new Date().toISOString() });
const rules = createRules(loadRules(read('../config/rules.json')), { corridorLengthM: corridor.length_m });
const speedup = Math.max(1, Number(process.env.SPEEDUP ?? 20));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killAtS = Number(process.env.KILL_TWIN_AT_S ?? 0);
const downS = Number(process.env.KILL_DOWN_S ?? 60);
const zonedLog = []; // what the zoned topic would hold
let twinState = killAtS > 0 ? 'armed' : 'up'; // armed → down → up

function emit(s, records) {
  if (!s) return;
  records.push({ kind: 'state', key: s.device_id, value: s });
  for (const a of rules.apply(s)) records.push({ kind: a.audience === 'police' ? 'police' : 'alert', key: a.device_id, value: a });
}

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
    const z = zoneEvent(corridor, r.value);
    zonedLog.push(z);
    const runS = (event_ts - start) / 1000;
    if (twinState === 'armed' && runS >= killAtS) {
      twinState = 'down';
      console.log(`twin killed at ${runS} s of event time`);
    }
    if (twinState === 'down') {
      if (runS < killAtS + downS) continue; // its input piles up in the topic
      twinState = 'up';
      twin = createTwin({ corridor, fleet, runId: new Date().toISOString() });
      console.log(`twin restarted: replaying ${zonedLog.length} zoned events from the start`);
      for (const ev of zonedLog) emit(twin.apply(ev), records);
      continue;
    }
    emit(twin.apply(z), records);
  }
  if (records.length) await postRecords(INGEST_URL, INGEST_TOKEN, records);
  if (n % 20 === 0) console.log(`#${n} packets`);
}
console.log(`done: ${n} packets`);
