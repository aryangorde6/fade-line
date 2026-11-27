// Creates the pipeline's topics (idempotent). The sandbox requires exactly 2
// partitions per topic, so every record is keyed by device to keep each
// truck's packets in order.
//   node tools/create-topics.js
import { kafka, TOPICS } from '../src/kafka.js';

const admin = kafka('admin').admin();
await admin.connect();
try {
  const existing = new Set(await admin.listTopics());
  const missing = Object.values(TOPICS).filter((t) => !existing.has(t));
  if (missing.length) {
    await admin.createTopics({
      topics: missing.map((topic) => ({ topic, numPartitions: 2, replicationFactor: 1 })),
    });
  }
  console.log('created:', missing.join(', ') || 'none');
  console.log('present:', Object.values(TOPICS).join(', '));
} finally {
  await admin.disconnect();
}
