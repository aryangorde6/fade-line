// Shared loop for the transforms (zone, twin, rules): read a topic, map each
// JSON value, send the results keyed by device to `to` (or to the topic a
// result names, which is how rules routes police alerts), commit only after
// the send (at least once). With replay, every start re-reads the topic
// from the earliest retained record, so a stateful stage rebuilds its state.
import { kafka, prefixed } from '../kafka.js';

export async function runTransform({ name, from, to, map, replay = false }) {
  const client = kafka(name);
  const consumer = client.consumer({ groupId: prefixed(`${name}-cg`) });
  const producer = client.producer();
  await Promise.all([consumer.connect(), producer.connect()]);
  await consumer.subscribe({ topic: from, fromBeginning: true });
  if (replay) {
    consumer.on(consumer.events.GROUP_JOIN, ({ payload }) => {
      for (const [topic, partitions] of Object.entries(payload.memberAssignment)) {
        for (const partition of partitions) consumer.seek({ topic, partition, offset: '0' });
      }
    });
  }
  const stop = async () => {
    await consumer.disconnect();
    await producer.disconnect();
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);

  let sent = 0;
  await consumer.run({
    eachBatch: async ({ batch, heartbeat }) => {
      const out = new Map(); // topic → messages
      for (const m of batch.messages) {
        let value;
        try {
          value = JSON.parse(String(m.value));
        } catch {
          console.warn(`${name}: skipped a non-JSON record at ${batch.partition}:${m.offset}`);
          continue;
        }
        for (const r of map(value) ?? []) {
          const topic = r.topic ?? to;
          if (!out.has(topic)) out.set(topic, []);
          out.get(topic).push({ key: r.key, value: JSON.stringify(r.value) });
        }
      }
      if (out.size) await producer.sendBatch({ topicMessages: [...out].map(([topic, messages]) => ({ topic, messages })) });
      for (const m of out.values()) sent += m.length;
      await heartbeat();
      console.log(`${name} p${batch.partition}: +${batch.messages.length} in, ${sent} out so far`);
    },
  });
}
