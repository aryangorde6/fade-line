// A recorded run: what the backend's /stream sent while the pipeline played the
// demo, with each record's arrival time. The screen plays it back at /?replay,
// so judges see a full run even when the pipeline is idle.
import { invalid } from './store.js';

export const FORMAT = 'fade-line-recording/1';

// Feeds text chunks in; calls onFrame(event, data) for each complete SSE frame.
export function createSseParser(onFrame) {
  let buf = '';
  return (chunk) => {
    buf += chunk.replace(/\r/g, '');
    let end;
    while ((end = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, end);
      buf = buf.slice(end + 2);
      let event = 'message';
      const data = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) onFrame(event, data.join('\n'));
    }
  };
}

// The records ({kind, value}) one frame carries: a snapshot gives one per item.
export function recordsOf(event, data) {
  const d = JSON.parse(data);
  let out = [];
  if (event === 'record') out = [{ kind: d.kind, value: d.value }];
  else if (event === 'snapshot') {
    for (const t of Object.values(d.trucks ?? {})) {
      if (t.event) out.push({ kind: 'event', value: t.event });
      if (t.state) out.push({ kind: 'state', value: t.state });
    }
    for (const a of d.alerts ?? []) out.push({ kind: 'alert', value: a });
    for (const p of d.police ?? []) out.push({ kind: 'police', value: p });
  }
  return out.filter((r) => !invalid(r));
}

// One record per line, so the file reads and diffs well.
export function formatRecording({ source, capturedAt, records }) {
  const head = JSON.stringify({ format: FORMAT, source, captured_at: capturedAt, count: records.length });
  return `${head.slice(0, -1)},"records":[\n${records.map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`;
}
