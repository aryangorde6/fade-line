import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCorridor } from '../src/corridor/corridor.js';
import { parseNrm } from '../src/ais140/nrm.js';
import { scenario, backdatedStart } from '../src/sim/scenario.js';
import { parseRecord } from '../src/pipeline/parse.js';
import { zoneEvent } from '../src/pipeline/zone.js';
import { createTwin, loadFleet } from '../src/pipeline/twin.js';
import { loadRules, createRules } from '../src/pipeline/rules.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const spec = read('../data/corridor.json');
const c = loadCorridor(spec);
const fleet = loadFleet(read('../data/fleet.json'));
const plan = read('../config/demo.json');
const START = Date.UTC(2026, 10, 28, 3, 0, 0);
const run = (opts = {}) => scenario(c, plan, fleet, { startMs: START, tunnels: spec.tunnels, ...opts });

// The whole Condense chain in-process: raw → parser → zone → twin → rules.
function chain(packets) {
  const twin = createTwin({ corridor: c, fleet, now: () => 0 });
  const rules = createRules(loadRules(read('../config/rules.json'), {}), { corridorLengthM: c.length_m, now: () => 0 });
  const out = { dlq: [], states: [], alerts: [] };
  packets.forEach(({ line, event_ts }, i) => {
    for (const r of parseRecord({ topic: 'raw', partition: 0, offset: String(i), timestamp: String(event_ts), value: JSON.stringify({ body: line, sent_ts: event_ts }) }, event_ts + 1000)) {
      if (r.dest === 'dlq') { out.dlq.push(r.value); continue; }
      const s = twin.apply(zoneEvent(c, r.value));
      if (!s) continue;
      out.states.push(s);
      out.alerts.push(...rules.apply(s));
    }
  });
  return out;
}

test('three trucks, one stream in event-time order, each truck in frame order', () => {
  const packets = run();
  for (let i = 1; i < packets.length; i++) assert.ok(packets[i].event_ts >= packets[i - 1].event_ts);
  const byTruck = Map.groupBy(packets.map(({ line }) => parseNrm(line)), (e) => e.device_id);
  assert.equal(byTruck.size, 3);
  for (const evs of byTruck.values()) evs.forEach((e, k) => assert.equal(e.frame_no, k + 1));
});

test('truck C: one ignition-off event packet at km 1, between two timer packets, ignition off after it', () => {
  const c3 = run().map(({ line }) => parseNrm(line)).filter((e) => e.device_id === '860000000000033');
  const k = c3.findIndex((e) => e.packet_type === 'IF');
  assert.equal(c3.filter((e) => e.packet_type === 'IF').length, 1);
  assert.equal(c3[k].alert_id, '08');
  assert.equal(c3[k].event_ts, START + 60_000 + 90_000); // 1000 m at 40 km/h = 90 s after its start
  assert.ok(c3[k - 1].event_ts < c3[k].event_ts && c3[k].event_ts <= c3[k + 1].event_ts); // km 1 falls on a timer tick here
  assert.ok(c3.slice(0, k).every((e) => e.ignition) && c3.slice(k).every((e) => !e.ignition));
  assert.equal(c3[k].main_input_v, 25.1);
});

test('in the tunnel the boxes lose the fix: those rows go to the DLQ, nothing else does', () => {
  const { dlq } = chain(run());
  assert.ok(dlq.length >= 6 && dlq.length <= 12, `dlq ${dlq.length}`);
  assert.ok(dlq.every((d) => d.reason === 'no gps fix'));
});

test('the twin bridges the tunnel: temperatures at the bottom match a run with no tunnel (±3 °F)', () => {
  const last = (states, id) => states.filter((s) => s.device_id === id).at(-1);
  const gap = chain(run()).states;
  const clear = chain(run({ tunnels: [] })).states;
  for (const id of ['860000000000017', '860000000000025', '860000000000033']) {
    const [a, b] = [last(gap, id), last(clear, id)];
    assert.ok(Math.abs(a.t_now_hi_f - b.t_now_hi_f) <= 3, `${id}: ${a.t_now_hi_f} vs ${b.t_now_hi_f}`);
  }
});

test('the demo story end to end: A no alerts; B fade risk and overspeed; C engine off; B and C reach the traffic post', () => {
  const { alerts } = chain(run());
  const by = (label, audience = 'fleet') => alerts.filter((a) => a.label === label && a.audience === audience && a.state === 'FIRING').map((a) => a.rule).sort();
  assert.deepEqual(by('A'), []);
  assert.deepEqual(by('B'), ['FADE_RISK', 'OVERSPEED']);
  assert.deepEqual(by('C'), ['ENGINE_OFF']);
  assert.deepEqual(by('A', 'police'), []);
  assert.deepEqual(by('B', 'police'), ['HOT_TRUCK_INBOUND']);
  assert.deepEqual(by('C', 'police'), ['HOT_TRUCK_INBOUND']);
  for (const label of ['B', 'C']) {
    const [on, off] = alerts.filter((a) => a.label === label && a.rule === 'HOT_TRUCK_INBOUND');
    assert.ok(on.eta_bottom_s <= 600 && on.eta_bottom_s > 580, `${label} fired ${on.eta_bottom_s} s out`);
    assert.equal(off?.state, 'CLEARED', `${label} clears at the end of the corridor`);
  }
  const eo = alerts.find((a) => a.rule === 'ENGINE_OFF');
  assert.equal(eo.event_ts, START + 150_000);
  assert.equal(eo.late, false);
});

test('a sped-up run is dated back so no packet is ever ahead of the clock', () => {
  const duration = run().at(-1).event_ts - START;
  for (const speedup of [1, 2, 10, 60]) {
    const now = START + 123_456;
    const start = backdatedStart(duration, speedup, now);
    for (const x of [0, duration / 3, duration]) assert.ok(start + x <= now + x / speedup + 1, `${speedup}x at ${x}`);
  }
  assert.equal(backdatedStart(duration, 1, START), START);
});
