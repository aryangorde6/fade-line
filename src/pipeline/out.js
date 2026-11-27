// The output stage's pure parts: turn Kafka messages into backend records, and
// POST them to the backend's /ingest.

// Which kind each logical topic (a TOPICS key) is, as the backend knows it.
export const KIND_OF = { events: 'event', state: 'state', fleetAlerts: 'alert', policeAlerts: 'police' };

export function toRecords(kind, messages) {
  const records = [];
  let skipped = 0;
  for (const m of messages) {
    let value;
    try {
      value = JSON.parse(String(m.value));
    } catch {
      value = null;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      records.push({ kind, key: m.key == null ? null : String(m.key), value });
    } else skipped++;
  }
  return { records, skipped };
}

// Throws on network errors and 5xx/401 (the caller retries the batch, so
// nothing is lost); a 400 or 413 would fail forever, so it is logged and skipped.
export async function postRecords(baseUrl, token, records, { fetchImpl = fetch, chunk = 500, timeoutMs = 10_000 } = {}) {
  const sum = { accepted: 0, duplicates: 0, rejected: 0, dropped: 0 };
  for (let i = 0; i < records.length; i += chunk) {
    const part = records.slice(i, i + chunk);
    const res = await fetchImpl(new URL('/ingest', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ records: part }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 400 || res.status === 413) {
      console.warn(`ingest refused ${part.length} records (${res.status}); skipped`);
      sum.dropped += part.length;
      continue;
    }
    if (!res.ok) throw new Error(`ingest answered ${res.status}`);
    const r = await res.json();
    sum.accepted += r.accepted;
    sum.duplicates += r.duplicates;
    sum.rejected += r.rejected;
  }
  return sum;
}
