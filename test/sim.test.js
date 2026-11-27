import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCorridor, snap } from '../src/corridor/corridor.js';
import { parseNrm } from '../src/ais140/nrm.js';
import { drive } from '../src/sim/truck.js';

const c = loadCorridor(JSON.parse(readFileSync(new URL('../data/corridor.json', import.meta.url))));
const TRUCK = { imei: '860000000000017', reg_no: 'MH00AA0001' };
const START = Date.UTC(2026, 10, 28, 3, 0, 0);

test('every packet parses and snaps back onto the road, in order', () => {
  const packets = [...drive(c, TRUCK, { startMs: START, cadenceS: 10, speedKmh: 40 })];
  assert.equal(packets.length, Math.floor(c.length_m / ((40 / 3.6) * 10)) + 1);
  let last = -1;
  packets.forEach(({ line, event_ts }, k) => {
    const ev = parseNrm(line);
    assert.equal(ev.event_ts, event_ts);
    assert.equal(ev.frame_no, k + 1);
    assert.equal(ev.device_id, TRUCK.imei);
    const s = snap(c, ev);
    assert.ok(s.ok, `packet ${k} did not snap: ${s.reason}`);
    assert.ok(s.chainage_m > last, `packet ${k} went backwards`);
    last = s.chainage_m;
  });
});

test('timer cadence sets the spacing', () => {
  const [a, b] = drive(c, TRUCK, { startMs: START, cadenceS: 30, speedKmh: 36 });
  assert.equal(b.event_ts - a.event_ts, 30_000);
  assert.equal(parseNrm(b.line).odometer_m - parseNrm(a.line).odometer_m, 300);
});
