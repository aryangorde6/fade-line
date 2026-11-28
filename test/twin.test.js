import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCorridor, profileAhead } from '../src/corridor/corridor.js';
import { parseNrm } from '../src/ais140/nrm.js';
import { drive } from '../src/sim/truck.js';
import { zoneEvent } from '../src/pipeline/zone.js';
import { createTwin, loadFleet } from '../src/pipeline/twin.js';
import { SETS, T_TOP_F, descend, emergencyStopRiseF } from '../src/physics/gsrs.js';
import { createStore } from '../src/web/store.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const c = loadCorridor(read('../data/corridor.json'));
const fleet = loadFleet(read('../data/fleet.json'));
const START = Date.UTC(2026, 10, 28, 3, 0, 0);
const A = { imei: '860000000000017', reg_no: 'MH00AA0001' }; // 30 t
const B = { imei: '860000000000025', reg_no: 'MH00AA0002' }; // 49 t
const C = { imei: '860000000000033', reg_no: 'MH00AA0003' }; // 40 t

// Simulator → parser → zone, as the pipeline does it.
const zoned = (truck, opts = {}) => [...drive(c, truck, { startMs: START, cadenceS: 10, speedKmh: 40, ...opts })]
  .map(({ line }) => zoneEvent(c, parseNrm(line)));
const run = (events) => {
  const twin = createTwin({ corridor: c, fleet, now: () => 0 });
  return events.map((e) => twin.apply(e));
};

test('zone: every simulated fix lands on the corridor, in the descent then the bottom', () => {
  const evs = zoned(A);
  assert.ok(evs.every((e) => e.on_corridor));
  assert.equal(evs[0].zone_kind, 'descent');
  assert.equal(evs.at(-1).zone_kind, 'bottom');
  const off = zoneEvent(c, { ...evs[0], lat: evs[0].lat + 0.01 });
  assert.deepEqual([off.on_corridor, off.off_reason, off.chainage_m], [false, 'off_corridor', null]);
});

test('the twin integrates to what the closed-form descent predicts (±5 °F)', () => {
  const states = run(zoned(A));
  assert.ok(states.every((s) => s.model_status === 'OK'));
  const last = states.at(-1);
  // The simulator stops at the last 10 s step before the end of the road.
  const road = profileAhead(c, 0).reduce((acc, seg) => {
    const done = acc.reduce((n, x) => n + x.length_m, 0);
    const left = last.chainage_m - done;
    if (left > 0) acc.push({ length_m: Math.min(seg.length_m, left), grade: seg.grade });
    return acc;
  }, []);
  const te = emergencyStopRiseF(30000, 40);
  for (const [set, field] of [['F80', 't_now_hi_f'], ['UPD', 't_now_lo_f']]) {
    const want = descend(SETS[set], road, { massKg: 30000, kmh: 40, engineKw: 30 }).bottomF - te;
    assert.ok(Math.abs(last[field] - want) <= 5, `${set}: twin ${last[field]} vs closed form ${want.toFixed(1)}`);
  }
});

test('hero beat through the pipeline: at 40 km/h, 30 t projects GREEN and 49 t RED from the first fix', () => {
  const [a] = run(zoned(A));
  const [b] = run(zoned(B));
  assert.ok(a.peak_hi_f <= 500 && a.peak_lo_f <= 500, `A ${a.peak_lo_f}/${a.peak_hi_f}`);
  assert.equal(a.fade_at_hi_m, null);
  assert.ok(b.peak_hi_f > 500 && b.peak_lo_f > 500, `B ${b.peak_lo_f}/${b.peak_hi_f}`);
  assert.ok(b.fade_at_hi_m > 0 && b.eta_fade_s > 0);
  assert.ok(b.safe_kmh < 40 && b.safe_kmh % 5 === 0, `B advisory ${b.safe_kmh}`);
  assert.equal(a.safe_kmh, 40); // capped at the posted limit
});

test('ignition off removes engine braking: the main track runs hotter, and the coast track already showed it', () => {
  const on = run(zoned(C));
  const off = run(zoned(C).map((e) => (e.chainage_m >= 1000 ? { ...e, ignition: false } : e)));
  assert.ok(off.at(-1).t_now_hi_f > on.at(-1).t_now_hi_f + 20, `${off.at(-1).t_now_hi_f} vs ${on.at(-1).t_now_hi_f}`);
  assert.ok(on[0].coast_peak_hi_f > on[0].peak_hi_f);
  const k = off.findIndex((s) => !s.ignition);
  assert.ok(Math.abs(off[k + 1].peak_hi_f - on[k + 1].coast_peak_hi_f) < 15);
});

test('duplicates give null; a late packet is flagged and changes no temperature', () => {
  const evs = zoned(A).slice(0, 10);
  const twin = createTwin({ corridor: c, fleet, now: () => 0 });
  const states = evs.map((e) => twin.apply(e));
  assert.equal(twin.apply(evs[5]), null);
  const late = twin.apply({ ...evs[4], frame_no: 999, live: false, ignition: false });
  assert.equal(late.late, true);
  assert.equal(late.ignition, false);
  assert.equal(late.t_now_hi_f, states.at(-1).t_now_hi_f);
  assert.equal(twin.apply(zoned(A)[10]).seq, 12);
});

test('unknown truck, off the corridor, and a first fix mid-descent', () => {
  const [ev] = zoned(A);
  assert.equal(run([{ ...ev, device_id: '869999999999999' }])[0].model_status, 'NO_MASTER');
  assert.equal(run([{ ...ev, on_corridor: false, chainage_m: null, off_reason: 'wrong_direction' }])[0].model_status, 'OFF_CORRIDOR');
  const [mid] = run(zoned(A, { fromM: 6000 }));
  assert.equal(mid.model_status, 'BACKFILLED');
  assert.ok(mid.t_now_hi_f > T_TOP_F + 50, `backfilled start ${mid.t_now_hi_f}`);
});

test('a new run from the top starts a new descent', () => {
  const twin = createTwin({ corridor: c, fleet, now: () => 0 });
  const first = zoned(A).map((e) => twin.apply(e));
  const again = zoned(A, { startMs: START + 3600_000 }).map((e) => twin.apply(e));
  assert.notEqual(first[0].descent_id, again[0].descent_id);
  assert.equal(again[0].t_now_hi_f, T_TOP_F);
});

test('an event packet and a timer packet in the same second: both applied, neither late, no heat for zero time', () => {
  const evs = zoned(C).slice(0, 5);
  const twin = createTwin({ corridor: c, fleet, now: () => 0 });
  evs.slice(0, 4).forEach((e) => twin.apply(e));
  const ifPkt = twin.apply({ ...evs[3], packet_type: 'IF', frame_no: 50, ignition: false });
  assert.equal(ifPkt.late, false);
  assert.equal(ifPkt.ignition, false);
  const next = twin.apply({ ...evs[4], ignition: false });
  const onRun = createTwin({ corridor: c, fleet, now: () => 0 });
  const onNext = evs.map((e) => onRun.apply(e)).at(-1);
  assert.ok(next.t_now_hi_f > onNext.t_now_hi_f, 'the interval after the event runs without engine braking');
});

test('kill test: a restarted twin replays its topic and picks up where the old one stopped, not from cold', () => {
  const evs = zoned(B);
  const full = run(evs);
  const k = 40;
  const down = 6; // fixes that arrive while the twin is down
  const opts = { corridor: c, fleet, now: () => 0 };
  const first = createTwin({ ...opts, runId: 'run-1' });
  const before = evs.slice(0, k).map((e) => first.apply(e));
  const second = createTwin({ ...opts, runId: 'run-2' });
  const replay = evs.slice(0, k + down).map((e) => second.apply(e));
  // The backend has seen the first k states, so only the missed fixes get through.
  const store = createStore();
  for (const s of before) store.apply({ kind: 'state', value: s });
  const fresh = replay.filter((s) => store.apply({ kind: 'state', value: s }));
  assert.equal(fresh.length, down);
  assert.ok(fresh.every((s) => s.twin_run === 'run-2'));
  assert.ok(fresh[0].t_now_hi_f >= before.at(-1).t_now_hi_f, `${fresh[0].t_now_hi_f} after vs ${before.at(-1).t_now_hi_f} before`);
  // From then on it is the same truck as if the twin had never stopped.
  const after = evs.slice(k + down).map((e) => second.apply(e));
  const strip = ({ decided_ts, twin_run, ...x }) => x;
  assert.deepEqual([...replay, ...after].map(strip), full.map(strip));
});
