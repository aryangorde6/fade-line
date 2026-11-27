// The parser stage as a pure function: one raw Kafka record in, a list of
// records out, each bound for the events topic or the dead-letter topic.
// No Kafka client here, so it is tested without a broker.
import { parseNrm, rejectReason, PARSER_VER } from '../ais140/nrm.js';

const MAX_RAW = 2048; // keep DLQ records small

// The raw value is normally {body, sent_ts} from our simulator. A tracker
// gateway may instead write the sentence as plain text, and a TCP read can
// carry several sentences separated by newlines: accept all three.
function unwrap(text) {
  try {
    const v = JSON.parse(text);
    if (v && typeof v.body === 'string') return { body: v.body, sent_ts: Number.isFinite(v.sent_ts) ? v.sent_ts : null };
  } catch {
    // not JSON: a plain sentence
  }
  return { body: text, sent_ts: null };
}

// record: {topic, partition, offset, timestamp, value} with value a string or
// Buffer, as kafkajs gives it. Returns [{dest: 'events' | 'dlq', key, value}].
export function parseRecord(record, nowMs) {
  const { topic, partition, offset } = record;
  const text = record.value == null ? '' : String(record.value);
  const recv_ts = Number(record.timestamp);
  const dlq = (reason, raw) => ({
    dest: 'dlq',
    key: `${topic}:${partition}:${offset}`,
    value: {
      stage: 'parser', reason, source_topic: topic, source_partition: partition, source_offset: String(offset),
      raw: raw.slice(0, MAX_RAW), stage_ver: PARSER_VER, at_ts: nowMs,
    },
  });

  const { body, sent_ts } = unwrap(text);
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [dlq('empty record', text)];

  return lines.map((line) => {
    let ev;
    try {
      ev = parseNrm(line);
    } catch (err) {
      return dlq(err.message, line);
    }
    const reason = rejectReason(ev, nowMs);
    if (reason) return dlq(reason, line);
    return { dest: 'events', key: ev.device_id, value: { ...ev, recv_ts, sent_ts } };
  });
}
