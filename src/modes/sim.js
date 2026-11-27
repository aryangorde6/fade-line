// MODE=sim: plays one truck down the corridor and produces its AIS-140 lines to
// the raw topic, keyed by IMEI, in real time (SPEEDUP > 1 plays faster).
import { readFileSync } from 'node:fs';
import { kafka, TOPICS } from '../kafka.js';
import { loadCorridor } from '../corridor/corridor.js';
import { drive } from '../sim/truck.js';

const corridor = loadCorridor(JSON.parse(readFileSync(new URL('../../data/corridor.json', import.meta.url))));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function run(env = process.env) {
  const truck = { imei: env.SIM_IMEI ?? '860000000000017', reg_no: env.SIM_REG ?? 'MH00AA0001' };
  const speedKmh = Number(env.SIM_SPEED_KMH ?? 40);
  const cadenceS = Number(env.SIM_CADENCE_S ?? 10);
  const speedup = Math.max(1, Number(env.SPEEDUP ?? 1));

  const producer = kafka('sim').producer();
  await producer.connect();
  try {
    const start = Date.now();
    for (const { event_ts, line } of drive(corridor, truck, { startMs: start, cadenceS, speedKmh })) {
      const wait = start + (event_ts - start) / speedup - Date.now();
      if (wait > 0) await sleep(wait);
      await producer.send({
        topic: TOPICS.raw,
        messages: [{ key: truck.imei, value: JSON.stringify({ body: line, sent_ts: Date.now() }) }],
      });
      console.log(new Date(event_ts).toISOString(), line.slice(0, 60) + '…');
    }
  } finally {
    await producer.disconnect();
  }
}
