// Oracle tests for the brake model. Expected values were worked out by hand
// from the published equations before the build (see README, "Physics").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SETS, descend, safeSpeedKmh, stepBetweenFixes, gradeBrakeHp,
  emergencyStopRiseF, kmhToMph, T_TOP_F,
} from '../src/physics/gsrs.js';

const near = (actual, expected, tol, what) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${what}: ${actual} vs ${expected} (±${tol})`);

const MASS = 40000; // kg
const KATRAJ_LIKE = [{ length_m: 6900, grade: 250 / 6900 }]; // 250 m over 6.9 km
const split = (profile, step) =>
  profile.flatMap(({ length_m, grade }) =>
    Array.from({ length: Math.round(length_m / step) }, () => ({ length_m: step, grade })));
const SIX_PCT_8KM = split([{ length_m: 8000, grade: 0.06 }], 100);

test('1. closed form, both calibrations (6.9 km at 3.6%, 40 t, 40 km/h)', () => {
  const mph = kmhToMph(40);
  near(SETS.F80.k1(mph), 1.8663, 0.0005, 'F80 K1');
  near(SETS.F80.k2(mph), 6.592, 0.0005, 'F80 K2');
  near(SETS.F80.dragLb(mph), 878.7, 0.05, 'F80 drag');
  near(SETS.UPD.k1(mph), 3.0118, 0.0005, 'UPD K1');
  near(SETS.UPD.k2(mph), 2.8243, 0.0005, 'UPD K2');
  near(SETS.UPD.dragLb(mph), 540.9, 0.05, 'UPD drag');

  const grade = KATRAJ_LIKE[0].grade;
  near(gradeBrakeHp(SETS.F80, MASS, grade, 40, 0), 153.5, 0.05, 'F80 HPB');
  near(gradeBrakeHp(SETS.UPD, MASS, grade, 40, 0), 175.9, 0.05, 'UPD HPB');
  near(emergencyStopRiseF(MASS, 40), 16.94, 0.01, 'TE');

  const opts = { massKg: MASS, kmh: 40, engineKw: 0 };
  const te = emergencyStopRiseF(MASS, 40);
  const f80 = descend(SETS.F80, KATRAJ_LIKE, opts);
  const upd = descend(SETS.UPD, KATRAJ_LIKE, opts);
  near(f80.bottomF - te, 412.1, 0.2, 'F80 T');
  near(f80.bottomF, 429.0, 0.2, 'F80 T+TE');
  near(upd.bottomF - te, 327.0, 0.2, 'UPD T');
  near(upd.bottomF, 344.0, 0.2, 'UPD T+TE');

  const geared = { ...opts, engineKw: 30 };
  near(descend(SETS.F80, KATRAJ_LIKE, geared).bottomF - te, 339.1, 0.2, 'F80 T, 30 kW');
  near(descend(SETS.UPD, KATRAJ_LIKE, geared).bottomF - te, 281.0, 0.2, 'UPD T, 30 kW');
});

test('2a. composition: 69 segments of 100 m match the single segment', () => {
  const opts = { massKg: MASS, kmh: 40, engineKw: 0 };
  const te = emergencyStopRiseF(MASS, 40);
  near(descend(SETS.F80, split(KATRAJ_LIKE, 100), opts).bottomF - te, 412.06, 0.01, 'F80');
  near(descend(SETS.UPD, split(KATRAJ_LIKE, 100), opts).bottomF - te, 327.02, 0.01, 'UPD');
});

test('2b. cadence: fixes every 1, 10 and 30 s agree within 0.1 °F', () => {
  const grade = KATRAJ_LIKE[0].grade;
  const v = 40 / 3.6;
  const end = 6900 / v;
  const fixAt = (t) => ({ t_s: t, kmh: 40, chainage_m: v * t, h_m: 1000 - grade * v * t });
  for (const set of [SETS.F80, SETS.UPD]) {
    const finals = [1, 10, 30].map((dt) => {
      let t = T_TOP_F;
      let prev = fixAt(0);
      for (let s = dt; ; s += dt) {
        const next = fixAt(Math.min(s, end));
        t = stepBetweenFixes(set, t, MASS, prev, next, 0);
        prev = next;
        if (s >= end) break;
      }
      return t;
    });
    const closed = descend(set, KATRAJ_LIKE, { massKg: MASS, kmh: 40, engineKw: 0 }).bottomF -
      emergencyStopRiseF(MASS, 40);
    for (const f of finals) near(f, closed, 0.1, `${set.id} fix cadence`);
  }
});

test('3. inverse: safe speed on 6% over 8 km, 40 t', () => {
  const gear = { massKg: MASS, engineKw: 30 };
  const neutral = { massKg: MASS, engineKw: 0 };
  assert.equal(safeSpeedKmh(SETS.F80, SIX_PCT_8KM, gear), 16, 'F80 in gear');
  assert.equal(safeSpeedKmh(SETS.UPD, SIX_PCT_8KM, gear), 44, 'UPD in gear');
  assert.equal(safeSpeedKmh(SETS.F80, SIX_PCT_8KM, neutral), 6, 'F80 neutral');
  assert.equal(safeSpeedKmh(SETS.UPD, SIX_PCT_8KM, neutral), 20, 'UPD neutral');
  near(descend(SETS.F80, SIX_PCT_8KM, { ...gear, kmh: 40 }).peakF, 666.2, 0.2, 'F80 at 40 km/h');
  near(descend(SETS.UPD, SIX_PCT_8KM, { ...gear, kmh: 40 }).peakF, 490.7, 0.2, 'UPD at 40 km/h');
});

test('3b. peak T+TE rises strictly with speed from 5 to 120 km/h', () => {
  for (const set of [SETS.F80, SETS.UPD]) {
    let last = -Infinity;
    for (let kmh = 5; kmh <= 120; kmh++) {
      const { peakF } = descend(set, SIX_PCT_8KM, { massKg: MASS, engineKw: 30, kmh });
      assert.ok(peakF > last, `${set.id} not rising at ${kmh} km/h`);
      last = peakF;
    }
  }
});
