// MODE=parser: raw AIS-140 records in, typed events out (keyed by IMEI, so each
// truck stays in order on one partition), bad rows to the dead-letter topic.
// At least once: offsets are committed only after the batch's output is sent,
// so a crash replays the batch and the twin drops the duplicates.
import { kafka, prefixed, TOPICS } from '../kafka.js';
import { parseRecord } from '../pipeline/parse.js';

export async function run() {
  const client = kafka('parser');
  const consumer = client.consumer({ groupId: prefixed('parser-cg') });
  const producer = client.producer();
  await Promise.all([consumer.connect(), producer.connect()]);
  await consumer.subscribe({ topic: TOPICS.raw, fromBeginning: true });

  const stop = async () => {
    await consumer.disconnect();
    await producer.disconnect();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  const counts = { events: 0, dlq: 0 };
  await consumer.run({
    eachBatch: async ({ batch, heartbeat }) => {
      const now = Date.now();
      const out = { [TOPICS.events]: [], [TOPICS.dlq]: [] };
      for (const m of batch.messages) {
        for (const r of parseRecord({ ...m, topic: batch.topic, partition: batch.partition }, now)) {
          out[TOPICS[r.dest]].push({ key: r.key, value: JSON.stringify(r.value) });
          counts[r.dest]++;
          if (r.dest === 'dlq') console.warn('dlq:', r.value.reason);
        }
      }
      const topicMessages = Object.entries(out)
        .filter(([, messages]) => messages.length)
        .map(([topic, messages]) => ({ topic, messages }));
      if (topicMessages.length) await producer.sendBatch({ topicMessages });
      await heartbeat();
      console.log(`batch p${batch.partition} +${batch.messages.length} → events ${counts.events}, dlq ${counts.dlq}`);
    },
  });
}
