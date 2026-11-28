// MODE=sim: plays the demo run (config/demo.json, or SIM_PLAN_JSON: three
// trucks, an engine-off, a tunnel) and produces the AIS-140 lines to the raw
// topic, keyed by IMEI, in real time. SPEEDUP > 1 plays faster; the run is then
// dated back so no packet is ever stamped ahead of the clock (the parser drops
// those). SIM_LOOP=true starts a fresh run a minute after each one ends;
// without it the process stays up, idle, after one run.
import { readFileSync } from 'node:fs';
import { kafka, TOPICS } from '../kafka.js';
import { loadCorridor } from '../corridor/corridor.js';
import { loadFleet } from '../pipeline/twin.js';
import { scenario, backdatedStart } from '../sim/scenario.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const spec = read('../../data/corridor.json');
const corridor = loadCorridor(spec);
const fleet = loadFleet(read('../../data/fleet.json'));
const plan = process.env.SIM_PLAN_JSON ? JSON.parse(process.env.SIM_PLAN_JSON) : read('../../config/demo.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function run(env = process.env) {
  const speedup = Math.max(1, Number(env.SPEEDUP ?? 1));
  const loop = env.SIM_LOOP === 'true';
  const producer = kafka('sim').producer();
  await producer.connect();
  const stop = async () => {
    await producer.disconnect();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  do {
    const duration = scenario(corridor, plan, fleet, { startMs: 0, tunnels: spec.tunnels }).at(-1).event_ts;
    const played = Date.now();
    const start = backdatedStart(duration, speedup, played);
    const packets = scenario(corridor, plan, fleet, { startMs: start, tunnels: spec.tunnels });
    console.log(`run: ${packets.length} packets from ${plan.trucks.length} trucks, ${Math.round(duration / 60000)} min at ${speedup}x`);
    for (const { event_ts, imei, line } of packets) {
      const wait = played + (event_ts - start) / speedup - Date.now();
      if (wait > 0) await sleep(wait);
      await producer.send({ topic: TOPICS.raw, messages: [{ key: imei, value: JSON.stringify({ body: line, sent_ts: Date.now() }) }] });
      console.log(new Date(event_ts).toISOString(), line.slice(0, 64) + '…');
    }
    if (loop) await sleep(60_000 / speedup);
  } while (loop);
  // One run only: stay up, idle, until stopped. On Condense the app runs as a
  // Kubernetes deployment, which would restart a process that exits and replay
  // the demo in a crash loop.
  await producer.disconnect();
  console.log('run finished; idle until stopped (SIM_LOOP=true repeats the run)');
  setInterval(() => {}, 2 ** 30);
}
