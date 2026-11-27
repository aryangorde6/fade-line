import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCorridor, pointAt, profileAhead, snap, zoneAt } from '../src/corridor/corridor.js';
import { SETS, descend, safeSpeedKmh } from '../src/physics/gsrs.js';

const spec = JSON.parse(readFileSync(new URL('../data/corridor.json', import.meta.url)));
const c = loadCorridor(spec);
const near = (actual, expected, tol, what) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: ${actual} vs ${expected} (±${tol})`);

test('profile matches the planning research (about 495 m over 11-13 km)', () => {
  near(c.points[0].h_m - c.points.at(-1).h_m, 495, 15, 'drop');
  assert.ok(c.length_m > 11000 && c.length_m < 14000, `length ${c.length_m}`);
  for (const g of c.segments) assert.ok(g.grade >= 0, 'profile only goes down');
  assert.ok(spec.tunnels.some((t) => t.from_m >= 5000 && t.to_m <= 7000), 'Adoshi tunnel near km 5.6');
});

test('snapping: on the road, off the road, wrong carriageway, slow trucks', () => {
  const at = pointAt(c, 4000);
  const ok = snap(c, { lat: at.lat, lon: at.lon, heading_deg: at.heading_deg, speed_kmh: 40 });
  assert.equal(ok.ok, true);
  near(ok.chainage_m, 4000, 1, 'chainage');
  assert.equal(ok.zone_kind, 'descent');

  assert.equal(snap(c, { lat: at.lat + 0.001, lon: at.lon, heading_deg: at.heading_deg, speed_kmh: 40 }).reason, 'off_corridor');
  assert.equal(snap(c, { ...at, heading_deg: (at.heading_deg + 180) % 360, speed_kmh: 40 }).reason, 'wrong_direction');
  assert.equal(snap(c, { ...at, heading_deg: 0, speed_kmh: 2 }).ok, true, 'heading ignored when slow');
  assert.equal(zoneAt(c, c.length_m - 500).kind, 'bottom');
});

test('profileAhead covers exactly the road left', () => {
  const left = profileAhead(c, 2550).reduce((s, g) => s + g.length_m, 0);
  near(left, c.length_m - 2550, 0.01, 'remaining length');
});

test('physics on the real corridor reproduces the research table (±10 °F)', () => {
  const road = profileAhead(c, 0);
  const peak = (set, massKg, kmh, engineKw) => descend(SETS[set], road, { massKg, kmh, engineKw }).peakF;
  // 40 t in neutral at 40 km/h: research 681 / 488.
  near(peak('F80', 40000, 40, 0), 681, 10, '40 t neutral F80');
  near(peak('UPD', 40000, 40, 0), 488, 10, '40 t neutral UPD');
  // 49 t in gear (30 kW): safe speeds 15 / 33 km/h.
  assert.equal(safeSpeedKmh(SETS.F80, road, { massKg: 49000, engineKw: 30 }), 15);
  assert.equal(safeSpeedKmh(SETS.UPD, road, { massKg: 49000, engineKw: 30 }), 33);
});

test('the hero beat: at the posted 40 km/h, 30 t stays GREEN and 49 t goes RED', () => {
  const road = profileAhead(c, 0);
  const both = (massKg) => ['F80', 'UPD'].map((s) => descend(SETS[s], road, { massKg, kmh: 40, engineKw: 30 }).peakF);
  assert.ok(both(30000).every((t) => t <= 500), `30 t: ${both(30000)}`);
  assert.ok(both(49000).every((t) => t > 500), `49 t: ${both(49000)}`);
});
