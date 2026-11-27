import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { formatNrm } from '../src/ais140/nrm.js';
import { parseRecord } from '../src/pipeline/parse.js';
import { loadCorridor } from '../src/corridor/corridor.js';
import { drive } from '../src/sim/truck.js';

const T0 = Date.UTC(2026, 10, 28, 8, 12, 10);
const LINE = {
  vendor_id: 'SIMVLT', firmware: '1.0.0', packet_type: 'NR', alert_id: '01', packet_status: 'L',
  imei: '860000000000017', reg_no: 'MH00AA0001', gps_fix: '1', date: '28112026', time: '081210',
  lat: '18.770000', lat_dir: 'N', lon: '73.342000', lon_dir: 'E', speed_kmh: '40.0', heading_deg: '290.0',
  sats: '14', altitude_m: '600.0', pdop: '1.1', hdop: '0.8', operator: 'SIMNET', ignition: '1',
  main_power: '1', main_input_v: '27.8', internal_batt_v: '4.1', emergency: '0', tamper: 'C', gsm: '24',
  mcc: '404', mnc: '90', lac: '1A2B', cell_id: '3C4D', din: '0001', dout: '00', ain1: '0.0', ain2: '0.0',
  odometer_m: '1000', frame_no: '000001',
};
const rec = (value, offset = '7') => ({ topic: 'p_ais140.raw.v1', partition: 1, offset, timestamp: String(T0 + 900), value });
const wrapped = (body) => Buffer.from(JSON.stringify({ body, sent_ts: T0 + 500 }));

test('a wrapped sentence becomes one event keyed by IMEI, with receive and send times', () => {
  const [r] = parseRecord(rec(wrapped(formatNrm(LINE))), T0 + 1000);
  assert.equal(r.dest, 'events');
  assert.equal(r.key, LINE.imei);
  assert.equal(r.value.event_ts, T0);
  assert.equal(r.value.recv_ts, T0 + 900);
  assert.equal(r.value.sent_ts, T0 + 500);
  assert.equal(r.value.speed_kmh, 40);
});

test('a plain-text record with two sentences gives two events in order', () => {
  const two = formatNrm(LINE) + '\r\n' + formatNrm({ ...LINE, time: '081220', frame_no: '000002' }) + '\n';
  const out = parseRecord(rec(two), T0 + 20_000);
  assert.deepEqual(out.map((r) => [r.dest, r.value.frame_no]), [['events', 1], ['events', 2]]);
  assert.equal(out[0].value.sent_ts, null);
});

test('bad rows go to the DLQ with their reason, source position and raw text', () => {
  const good = formatNrm(LINE);
  const cases = [
    [good.replace(/[0-9A-F]{2}\*$/, '00*'), /checksum/],
    [good.slice(0, 40), /not a \$/],
    [formatNrm({ ...LINE, gps_fix: '0' }), /no gps fix/],
    [formatNrm({ ...LINE, date: '29112026' }), /future/],
    ['', /empty record/],
  ];
  for (const [body, reason] of cases) {
    const [r] = parseRecord(rec(wrapped(body)), T0 + 1000);
    assert.equal(r.dest, 'dlq', body);
    assert.match(r.value.reason, reason);
    assert.equal(r.key, 'p_ais140.raw.v1:1:7');
    assert.equal(r.value.source_offset, '7');
    assert.equal(r.value.stage, 'parser');
  }
  const [bad] = parseRecord(rec(wrapped(good.slice(0, 40))), T0);
  assert.equal(bad.value.raw, good.slice(0, 40));
});

test('a null value (tombstone) goes to the DLQ instead of crashing', () => {
  const [r] = parseRecord(rec(null), T0);
  assert.equal(r.dest, 'dlq');
  assert.match(r.value.reason, /empty/);
});

test('one bad sentence in a batch does not take the good ones with it', () => {
  const body = [formatNrm(LINE), 'garbage', formatNrm({ ...LINE, frame_no: '000002' })].join('\n');
  assert.deepEqual(parseRecord(rec(body), T0 + 1000).map((r) => r.dest), ['events', 'dlq', 'events']);
});

test('the simulator\'s whole descent passes the parser with nothing in the DLQ', () => {
  const c = loadCorridor(JSON.parse(readFileSync(new URL('../data/corridor.json', import.meta.url))));
  const truck = { imei: '860000000000017', reg_no: 'MH00AA0001' };
  const start = Date.now() - 3600_000;
  let n = 0;
  for (const { line, event_ts } of drive(c, truck, { startMs: start, cadenceS: 10, speedKmh: 40 })) {
    const [r] = parseRecord(rec(Buffer.from(JSON.stringify({ body: line, sent_ts: event_ts })), String(n)), event_ts + 1000);
    assert.equal(r.dest, 'events', r.value.reason);
    n++;
  }
  assert.ok(n > 100);
});
