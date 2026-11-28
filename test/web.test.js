import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/web/server.js';
import { toRecords, postRecords } from '../src/pipeline/out.js';

const TOKEN = 't'.repeat(40);
const PUBLIC = fileURLToPath(new URL('../public', import.meta.url));
const T0 = Date.UTC(2026, 10, 28, 8, 0, 0);
const ev = (frame, extra = {}) => ({
  device_id: '860000000000017', reg_no: 'MH00AA0001', frame_no: frame, packet_type: 'NR',
  event_ts: T0 + frame * 10_000, speed_kmh: 40, ignition: true, lat: 18.77, lon: 73.34, ...extra,
});

let server;
let base;
before(async () => {
  server = createServer({ token: TOKEN, publicDir: PUBLIC, corridorFile: fileURLToPath(new URL('../data/corridor.json', import.meta.url)) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const post = (body, token = TOKEN) => fetch(`${base}/ingest`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

async function openStream(url) {
  const res = await fetch(url);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  async function next() {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const frame = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const e = /^event: (.*)$/m.exec(frame);
        const d = /^data: (.*)$/m.exec(frame);
        if (e && d) return { event: e[1], data: JSON.parse(d[1]) };
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buf += dec.decode(value, { stream: true });
    }
  }
  return { res, next, close: () => reader.cancel() };
}

test('ingest needs the bearer token', async () => {
  assert.equal((await post({ records: [] }, null)).status, 401);
  assert.equal((await post({ records: [] }, 'x'.repeat(40))).status, 401);
  assert.equal((await post({ records: [] })).status, 200);
});

test('ingest refuses bad bodies', async () => {
  assert.equal((await post('{not json')).status, 400);
  assert.equal((await post({ nope: 1 })).status, 400);
  assert.equal((await post({ records: Array(1001).fill({}) })).status, 400);
  assert.equal((await post('x'.repeat((1 << 20) + 1))).status, 413);
  assert.equal((await fetch(`${base}/ingest`)).status, 405);
});

test('records stream live after a snapshot; duplicates and invalid records are not broadcast', async () => {
  const s = await openStream(`${base}/stream`);
  assert.equal(s.res.headers.get('content-type'), 'text/event-stream');
  assert.equal((await s.next()).event, 'snapshot');

  const records = [
    { kind: 'event', key: '860000000000017', value: ev(1) },
    { kind: 'event', key: '860000000000017', value: ev(1) }, // duplicate
    { kind: 'event', key: '860000000000017', value: { event_ts: T0 } }, // no device_id
    { kind: 'bogus', key: null, value: ev(2) },
  ];
  assert.deepEqual(await (await post({ records })).json(), { accepted: 1, duplicates: 1, rejected: 2 });
  const got = await s.next();
  assert.equal(got.event, 'record');
  assert.equal(got.data.kind, 'event');
  assert.equal(got.data.value.frame_no, 1);
  await s.close();
});

test('a late packet never moves the truck backwards in the snapshot', async () => {
  await post({ records: [{ kind: 'event', key: 'k', value: ev(5) }, { kind: 'event', key: 'k', value: ev(3) }] });
  const s = await openStream(`${base}/stream`);
  const snap = (await s.next()).data;
  assert.equal(snap.trucks['860000000000017'].event.frame_no, 5);
  await s.close();
});

test('alerts are kept by episode and replayed in the snapshot', async () => {
  const alert = { episode_id: 'ep1', rule: 'ENGINE_OFF', device_id: '860000000000017', event_ts: T0 };
  const r = await (await post({ records: [{ kind: 'alert', key: 'k', value: alert }, { kind: 'alert', key: 'k', value: alert }] })).json();
  assert.equal(r.accepted, 1);
  const s = await openStream(`${base}/stream`);
  assert.deepEqual((await s.next()).data.alerts.map((a) => a.episode_id), ['ep1']);
  await s.close();
});

test('the page is served with a content security policy, and nothing outside public/', async () => {
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  for (const p of ['/..%2fsrc%2fapp.js', '/%2e%2e/package.json', '/nope.html', '/%E0%A4%A']) {
    const status = await new Promise((resolve) => {
      http.get(`${base}${p}`, (res) => { res.resume(); resolve(res.statusCode); });
    });
    assert.ok(status === 404 || status === 400, `${p} gave ${status}`);
  }
});

test('health reports counts', async () => {
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.ok, true);
  assert.ok(h.accepted >= 1);
});

test('the viewer cap answers 503', async () => {
  const small = createServer({ token: TOKEN, publicDir: PUBLIC, maxClients: 1 });
  await new Promise((r) => small.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${small.address().port}/stream`;
  const first = await openStream(url);
  await first.next();
  assert.equal((await fetch(url)).status, 503);
  await first.close();
  small.closeAllConnections();
  small.close();
});

test('the server will not start with a short token', () => {
  assert.throws(() => createServer({ token: 'short', publicDir: PUBLIC }), /INGEST_TOKEN/);
});

test('out: Kafka messages become records; junk is skipped', () => {
  const { records, skipped } = toRecords('event', [
    { key: Buffer.from('860000000000017'), value: Buffer.from(JSON.stringify(ev(1))) },
    { key: null, value: Buffer.from('not json') },
    { key: null, value: Buffer.from('[1,2]') },
  ]);
  assert.equal(skipped, 2);
  assert.deepEqual(records, [{ kind: 'event', key: '860000000000017', value: ev(1) }]);
});

test('out: POSTs reach the stream end to end, in chunks', async () => {
  const s = await openStream(`${base}/stream`);
  await s.next();
  const records = [10, 11, 12].map((f) => ({ kind: 'event', key: 'k', value: ev(f) }));
  const r = await postRecords(base, TOKEN, records, { chunk: 2 });
  assert.deepEqual(r, { accepted: 3, duplicates: 0, rejected: 0, dropped: 0 });
  const frames = [await s.next(), await s.next(), await s.next()].map((m) => m.data.value.frame_no);
  assert.deepEqual(frames, [10, 11, 12]);
  await s.close();
});

test('out: a 5xx or bad token throws (the batch is retried); a 400 is skipped', async () => {
  const fake = (status) => async () => new Response('{}', { status });
  const one = [{ kind: 'event', key: 'k', value: ev(1) }];
  await assert.rejects(postRecords(base, TOKEN, one, { fetchImpl: fake(503) }), /503/);
  await assert.rejects(postRecords(base, 'wrong'.repeat(10), one), /401/);
  assert.equal((await postRecords(base, TOKEN, one, { fetchImpl: fake(400) })).dropped, 1);
});

test('the road profile and the fonts are served for the screen', async () => {
  const c = await (await fetch(`${base}/corridor.json`)).json();
  assert.equal(c.length_m, 12700);
  assert.deepEqual(Object.keys(c.points[0]), ['c', 'h']);
  const font = await fetch(`${base}/fonts/Overpass-Regular.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
  for (const page of ['/', '/pipe.html', '/desk.js', '/desk.css', '/police.html', '/sign.js', '/sign.css']) assert.equal((await fetch(`${base}${page}`)).status, 200, page);
  // The roadside sign has a short address and the same CSP as every page.
  const sign = await fetch(`${base}/sign`);
  assert.equal(sign.status, 200);
  assert.match(sign.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(await sign.text(), /roadside sign/);
});
