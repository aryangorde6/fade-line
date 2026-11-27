// MODE=out: the Output connector. Reads the chosen topics and POSTs each batch
// to the backend's /ingest. Offsets are committed only after the POST succeeds
// (at least once; the backend drops duplicates).
//   INGEST_URL    the backend's base URL (https://…)
//   INGEST_TOKEN  shared bearer token, the same value as on the backend
//   OUT_TOPICS    logical topics, default events,state,fleetAlerts,policeAlerts
//   OUT_GROUP     consumer group suffix, default out-cg (a second deployment
//                 with other topics needs its own)
import { kafka, prefixed, TOPICS } from '../kafka.js';
import { KIND_OF, toRecords, postRecords } from '../pipeline/out.js';

export async function run(env = process.env) {
  const url = env.INGEST_URL;
  const token = env.INGEST_TOKEN;
  if (!url || !token) throw new Error('INGEST_URL and INGEST_TOKEN must be set');
  const names = (env.OUT_TOPICS ?? 'events,state,fleetAlerts,policeAlerts').split(',').map((s) => s.trim()).filter(Boolean);
  for (const n of names) if (!KIND_OF[n]) throw new Error(`OUT_TOPICS: unknown topic ${n} (use ${Object.keys(KIND_OF).join(', ')})`);
  const kindOf = Object.fromEntries(names.map((n) => [TOPICS[n], KIND_OF[n]]));

  const consumer = kafka('out').consumer({ groupId: prefixed(env.OUT_GROUP ?? 'out-cg') });
  await consumer.connect();
  await consumer.subscribe({ topics: Object.keys(kindOf), fromBeginning: true });
  const stop = async () => {
    await consumer.disconnect();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  await consumer.run({
    eachBatch: async ({ batch, heartbeat }) => {
      const { records, skipped } = toRecords(kindOf[batch.topic], batch.messages);
      if (skipped) console.warn(`${batch.topic}: skipped ${skipped} non-JSON messages`);
      const r = records.length ? await postRecords(url, token, records) : null;
      await heartbeat();
      if (r) console.log(`${batch.topic} p${batch.partition}: +${r.accepted} new, ${r.duplicates} dup, ${r.rejected} rejected`);
    },
  });
}
