// Creates the pipeline's topics (idempotent). The sandbox requires exactly 2
// partitions per topic, so every record is keyed by device to keep each
// truck's packets in order.
//   node tools/create-topics.js
//   TOPIC_RETENTION_MS=7200000 node tools/create-topics.js   (ask for longer
//   retention, so a restarted twin can replay a slow truck's whole descent; the
//   sandbox's default is 30 min and it may refuse)
import { kafka, TOPICS } from '../src/kafka.js';

const admin = kafka('admin').admin();
await admin.connect();
try {
  const existing = new Set(await admin.listTopics());
  const missing = Object.values(TOPICS).filter((t) => !existing.has(t));
  if (missing.length) {
    await admin.createTopics({
      topics: missing.map((topic) => ({
        topic,
        numPartitions: 2,
        replicationFactor: 1,
        ...(process.env.TOPIC_RETENTION_MS && { configEntries: [{ name: 'retention.ms', value: String(process.env.TOPIC_RETENTION_MS) }] }),
      })),
    });
  }
  console.log('created:', missing.join(', ') || 'none');
  console.log('present:', Object.values(TOPICS).join(', '));
} finally {
  await admin.disconnect();
}
