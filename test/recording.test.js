import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSseParser, recordsOf, formatRecording, FORMAT } from '../src/web/recording.js';
import { createServer } from '../src/web/server.js';

const T0 = Date.UTC(2026, 10, 28, 8, 0, 0);
const state = { device_id: '860000000000025', event_ts: T0, peak_hi_f: 743, peak_lo_f: 525 };
const alert = { device_id: '860000000000025', event_ts: T0 + 10_000, episode_id: 'x:FADE_RISK:1', rule: 'FADE_RISK', state: 'FIRING' };

test('SSE frames split across chunks are reassembled; comments and retry lines are ignored', () => {
  const frames = [];
  const feed = createSseParser((e, d) => frames.push([e, d]));
  const text = `retry: 3000\nevent: snapshot\ndata: {"trucks":{}}\n\n: ping\n\nevent: record\ndata: ${JSON.stringify({ kind: 'state', value: state })}\n\n`;
  for (let i = 0; i < text.length; i += 7) feed(text.slice(i, i + 7));
  assert.deepEqual(frames.map(([e]) => e), ['snapshot', 'record']);
  assert.deepEqual(JSON.parse(frames[1][1]).value, state);
});

test('a snapshot becomes one record per item; invalid records are dropped', () => {
  const snap = { trucks: { a: { event: { ...state, frame_no: 1 }, state } }, alerts: [alert], police: [] };
  assert.deepEqual(recordsOf('snapshot', JSON.stringify(snap)).map((r) => r.kind), ['event', 'state', 'alert']);
  assert.deepEqual(recordsOf('record', JSON.stringify({ kind: 'alert', value: alert })), [{ kind: 'alert', value: alert }]);
  assert.deepEqual(recordsOf('record', JSON.stringify({ kind: 'state', value: { event_ts: T0 } })), []); // no device_id
  assert.deepEqual(recordsOf('record', JSON.stringify({ kind: 'nope', value: state })), []);
});

test('the recording file parses back with its source, one record per line, and the backend serves it', async () => {
  const records = [{ t: 0, kind: 'state', value: state }, { t: 1200, kind: 'alert', value: alert }];
  const text = formatRecording({ source: 'test run', capturedAt: new Date(T0).toISOString(), records });
  const run = JSON.parse(text);
  assert.equal(run.format, FORMAT);
  assert.equal(run.source, 'test run');
  assert.equal(run.count, 2);
  assert.deepEqual(run.records, records);
  assert.equal(text.trim().split('\n').length, 4);

  const dir = mkdtempSync(path.join(tmpdir(), 'fl-pub-'));
  mkdirSync(path.join(dir, 'recorded'));
  writeFileSync(path.join(dir, 'recorded', 'run.json'), text);
  const server = createServer({ token: 't'.repeat(40), publicDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/recorded/run.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal((await res.json()).count, 2);
    assert.equal((await fetch(`${base}/recorded/run.json`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${base}/recorded/none.json`, { method: 'HEAD' })).status, 404);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
