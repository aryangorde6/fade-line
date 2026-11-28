import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCorridor } from '../src/corridor/corridor.js';
import { parseNrm } from '../src/ais140/nrm.js';
import { drive } from '../src/sim/truck.js';
import { zoneEvent } from '../src/pipeline/zone.js';
import { createTwin, loadFleet } from '../src/pipeline/twin.js';
import { loadRules, createRules } from '../src/pipeline/rules.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url)));
const c = loadCorridor(read('../data/corridor.json'));
const fleet = loadFleet(read('../data/fleet.json'));
const CFG = loadRules(read('../config/rules.json'), {});
const START = Date.UTC(2026, 10, 28, 3, 0, 0);
const truck = (n) => ({ imei: `8600000000000${n}`, reg_no: 'X' });

// Simulator → parser → zone → twin, then optionally tweak the zoned events.
function states(n, { speedKmh = 40, tweak = (e) => e } = {}) {
  const twin = createTwin({ corridor: c, fleet, now: () => 0 });
  return [...drive(c, truck(n), { startMs: START, cadenceS: 10, speedKmh })]
    .map(({ line }) => tweak(zoneEvent(c, parseNrm(line))))
    .map((e) => twin.apply(e));
}
const fire = (ss, cfg = CFG) => {
  const rules = createRules(cfg, { corridorLengthM: c.length_m, now: () => 0 });
  return ss.flatMap((s) => rules.apply(s));
};

test('truck A (30 t, 40 km/h, engine on): no alerts at all', () => {
  assert.deepEqual(fire(states(17)), []);
});

test('truck B (49 t at 40 km/h): FADE_RISK on the 2nd fix and OVERSPEED after 20 s, each once', () => {
  const alerts = fire(states(25));
  const fr = alerts.filter((a) => a.rule === 'FADE_RISK' && a.state === 'FIRING');
  const os = alerts.filter((a) => a.rule === 'OVERSPEED' && a.state === 'FIRING');
  assert.equal(fr.length, 1);
  assert.equal(fr[0].event_ts, START + 10_000);
  assert.equal(fr[0].episode_id, `860000000000025:${c.id}:${START}:FADE_RISK:1`);
  assert.match(fr[0].message, /past 500 °F under both calibrations, from km 6\.\d\. Slow to 15 km\/h/);
  assert.equal(os.length, 1);
  assert.equal(os[0].event_ts, START + 20_000);
  assert.equal(os[0].severity, 'warning');
});

test('past the descent (the bottom) fleet alerts clear but never fire, so no card outlasts the danger', () => {
  const ss = states(25);
  const alerts = fire(ss);
  const zoneAt = (a) => ss.find((s) => s.event_ts === a.event_ts).zone_kind;
  for (const rule of ['FADE_RISK', 'OVERSPEED']) {
    const cl = alerts.filter((a) => a.rule === rule && a.state === 'CLEARED');
    assert.equal(cl.length, 1, rule);
    assert.equal(zoneAt(cl[0]), 'bottom', rule);
  }
  assert.ok(alerts.filter((a) => a.state === 'FIRING' && a.audience === 'fleet').every((a) => zoneAt(a) === 'descent'));
  // Policy: without clear_only_zones the bottom is ignored and the cards stay up.
  assert.deepEqual(fire(ss, { ...CFG, clear_only_zones: [] }).filter((a) => a.audience === 'fleet' && a.state === 'CLEARED'), []);
  assert.throws(() => loadRules({ ...CFG, clear_only_zones: 'bottom' }, {}), /clear_only_zones/);
});

test('B slowing to its advisory speed clears OVERSPEED after 20 s', () => {
  const ss = states(25, { speedKmh: 40 }).slice(0, 6);
  const slow = ss.slice(3).map((s, i) => ({ ...s, speed_kmh: 15, event_ts: s.event_ts }));
  const alerts = fire([...ss.slice(0, 3), ...slow]);
  assert.deepEqual(alerts.filter((a) => a.rule === 'OVERSPEED').map((a) => a.state), ['FIRING', 'CLEARED']);
});

test('truck C, ignition off at km 1: ENGINE_OFF fires on that packet with the distance to the bottom', () => {
  const alerts = fire(states(33, { tweak: (e) => (e.chainage_m >= 1000 ? { ...e, ignition: false } : e) }));
  const eo = alerts.filter((a) => a.rule === 'ENGINE_OFF');
  assert.equal(eo.length, 1);
  assert.ok(eo[0].chainage_m >= 1000 && eo[0].chainage_m < 1120);
  assert.equal(eo[0].severity, 'critical');
  assert.match(eo[0].message, /Ignition off while moving.*11\.\d km \/ \d+ min to the bottom/);
  assert.equal(alerts.filter((a) => a.rule === 'FADE_RISK').length, 0); // AMBER: no card
});

test('a late history packet with the ignition off still fires ENGINE_OFF, marked late', () => {
  const ss = states(33).slice(0, 8);
  const late = { ...ss[3], late: true, ignition: false, packet_type: 'IF' };
  const eo = fire([...ss, late]).filter((a) => a.rule === 'ENGINE_OFF');
  assert.equal(eo.length, 1);
  assert.equal(eo[0].late, true);
  assert.equal(eo[0].event_ts, ss[3].event_ts);
});

test('a replay (twin restart) produces no new alerts; a rerun gives the same episode IDs', () => {
  const ss = states(25);
  const rules = createRules(CFG, { corridorLengthM: c.length_m, now: () => 0 });
  const first = ss.flatMap((s) => rules.apply(s));
  assert.deepEqual(ss.flatMap((s) => rules.apply(s)), []);
  assert.deepEqual(fire(ss).map((a) => a.episode_id), first.map((a) => a.episode_id));
});

test('policy is configuration: a disabled rule or a higher limit changes the alerts, and RULES_JSON overrides the file', () => {
  const off = { ...CFG, fade_risk: { ...CFG.fade_risk, enabled: false } };
  assert.equal(fire(states(25), off).filter((a) => a.rule === 'FADE_RISK').length, 0);
  const lenient = { ...CFG, fade_limit_f: 800 };
  assert.equal(fire(states(25), lenient).filter((a) => a.rule === 'FADE_RISK').length, 0);
  const env = loadRules(CFG, { RULES_JSON: JSON.stringify({ ...CFG, version: 'from-env' }) });
  assert.equal(env.version, 'from-env');
  assert.throws(() => loadRules({ zones: [] }, {}), /missing/);
});

test('states off the corridor, without a truck record, or outside the descent zone raise nothing', () => {
  const [s] = states(25);
  const rules = createRules(CFG, { corridorLengthM: c.length_m });
  for (const bad of [{ model_status: 'OFF_CORRIDOR' }, { model_status: 'NO_MASTER' }, { zone_kind: 'bottom' }]) {
    assert.deepEqual(rules.apply({ ...s, ignition: false, ...bad }), []);
  }
});

test('police route: B still RED 10 min out reaches the traffic post once, with its reasons; disabled or cooled, nothing', () => {
  const alerts = fire(states(25));
  const pol = alerts.filter((a) => a.audience === 'police');
  assert.deepEqual(pol.map((a) => a.state), ['FIRING', 'CLEARED']);
  assert.equal(pol[0].rule, 'HOT_TRUCK_INBOUND');
  assert.deepEqual(pol[0].reasons, ['FADE_RISK']);
  // It arrives on the same fix its FADE_RISK clears: still logged as arrived (reasons kept), not stood down.
  assert.deepEqual(pol[1].reasons, ['FADE_RISK']);
  assert.ok(c.length_m - pol[1].chainage_m <= CFG.police.clear_within_m);
  assert.equal(pol[0].severity, 'critical');
  assert.match(pol[0].message, /Hot truck inbound to the bottom of the ghat: truck B, 49 t, brakes past the fade limit.*10 min out at 40 km\/h/);
  assert.ok(alerts.filter((a) => a.audience === 'fleet').every((a) => a.rule !== 'HOT_TRUCK_INBOUND'));
  assert.deepEqual(fire(states(25), { ...CFG, police: { ...CFG.police, enabled: false } }).filter((a) => a.audience === 'police'), []);
  // A truck that cooled before it got close: FADE_RISK clears, nothing goes to the police.
  const cooled = states(25).map((s) => (s.eta_bottom_s < 700 ? { ...s, peak_lo_f: 300, peak_hi_f: 400 } : s));
  assert.deepEqual(fire(cooled).filter((a) => a.audience === 'police'), []);
  assert.throws(() => loadRules({ ...CFG, police: { enabled: true } }, {}), /police needs/);
});

test('kill test: rules fed a restarted twin\'s replay raise exactly the alerts of an uninterrupted run', () => {
  const ss = states(25);
  const k = 90; // past the rules stage's own 64-record duplicate memory
  const rules = createRules(CFG, { corridorLengthM: c.length_m, now: () => 0 });
  const got = [...ss.slice(0, k), ...ss.slice(0, k + 6), ...ss.slice(k + 6)].flatMap((s) => rules.apply(s));
  assert.deepEqual(got.map((a) => `${a.episode_id}|${a.state}`), fire(ss).map((a) => `${a.episode_id}|${a.state}`));
});
