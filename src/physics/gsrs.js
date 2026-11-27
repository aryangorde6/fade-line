// Brake temperature model: the Grade Severity Rating System (GSRS).
//
//   T(t) = T0 + (T_inf - T0 + K2 * HPB) * (1 - exp(-K1 * t))
//
// T in °F, t in hours, HPB = brake horsepower. The model is imperial, so all
// inputs are converted at the edges. Two published calibrations:
//   F80: FHWA-RD-79-116 (Myers et al., 1980), thermocouples in the linings.
//   UPD: updated WYDOT constants as tabulated in MPC-23-496 (2023), eqs 15-23.
// The gap between them is a calibration gap, not a confidence interval.

export const SETS = {
  F80: {
    id: 'F80',
    label: 'conservative (FHWA 1980)',
    k1: (mph) => 1.23 + 0.0256 * mph, // 1/hour
    k2: (mph) => 1 / (0.1 + 0.00208 * mph), // °F per hp
    dragLb: (mph) => 450 + 17.25 * mph,
  },
  UPD: {
    id: 'UPD',
    label: 'optimistic (updated)',
    k1: (mph) => 1.5 * (1.1852 + 0.0331 * mph),
    k2: (mph) => 1 / (0.1602 + 0.0078 * mph),
    dragLb: (mph) => 459.35 + 0.132 * mph * mph,
  },
};

export const T_AMBIENT_F = 90;
export const T_TOP_F = 150; // brakes at the top of the descent
export const FADE_LIMIT_F = 500;

const LB_PER_KG = 2.20462262;
const MPH_PER_KMH = 0.621371192;
const HP_PER_KW = 1.34102209;
const N_PER_LB = 4.44822162;
const W_PER_HP = 745.699872;
const G = 9.80665;

export const kgToLb = (kg) => kg * LB_PER_KG;
export const kmhToMph = (kmh) => kmh * MPH_PER_KMH;
export const kwToHp = (kw) => kw * HP_PER_KW;

// Extra temperature from one emergency stop (MPC-23-496). Adding it also makes
// the peak temperature rise monotonically with speed, which the inverse needs.
export function emergencyStopRiseF(massKg, kmh) {
  const mph = kmhToMph(kmh);
  return 3.11e-7 * kgToLb(massKg) * mph * mph;
}

// One GSRS step: temperature after `hours` with constant brake power.
// k2Factor scales K2: (10 / braked wheel-ends) x brake condition.
export function stepTempF(set, tF, brakeHp, mph, hours, k2Factor = 1) {
  const decay = 1 - Math.exp(-set.k1(mph) * hours);
  return tF + (T_AMBIENT_F - tF + set.k2(mph) * k2Factor * brakeHp) * decay;
}

// Brake horsepower at constant speed on a constant grade (fraction, rise/run).
export function gradeBrakeHp(set, massKg, grade, kmh, engineKw) {
  const mph = kmhToMph(kmh);
  const hp = ((kgToLb(massKg) * grade - set.dragLb(mph)) * mph) / 375 - kwToHp(engineKw);
  return Math.max(0, hp);
}

// Brake horsepower between two fixes, from the energy balance:
//   P = [m g (h0 - h1) - ½ m (v1² - v0²) - F_drag(v̄) Δs - P_eng Δt] / Δt
// Heights come from the corridor table, never from GPS altitude.
export function fixBrakeHp(set, massKg, a, b, engineKw) {
  const dt = b.t_s - a.t_s;
  if (!(dt > 0)) throw new Error(`fixes out of order: dt=${dt}`);
  const v0 = a.kmh / 3.6;
  const v1 = b.kmh / 3.6;
  const ds = b.chainage_m - a.chainage_m;
  const dragN = set.dragLb(kmhToMph((a.kmh + b.kmh) / 2)) * N_PER_LB;
  const watts =
    (massKg * G * (a.h_m - b.h_m) - 0.5 * massKg * (v1 * v1 - v0 * v0) - dragN * ds) / dt -
    engineKw * 1000;
  return Math.max(0, watts / W_PER_HP);
}

// Advance a temperature from fix a to fix b (the twin's per-packet update).
export function stepBetweenFixes(set, tF, massKg, a, b, engineKw, k2Factor = 1) {
  const hp = fixBrakeHp(set, massKg, a, b, engineKw);
  const meanMph = kmhToMph((a.kmh + b.kmh) / 2);
  return stepTempF(set, tF, hp, meanMph, (b.t_s - a.t_s) / 3600, k2Factor);
}

// Run the recursion down a profile at constant speed.
// profile: [{ length_m, grade }, ...] from the current position to the bottom.
// Returns the peak and bottom T+TE and the distance (m) where T+TE first
// exceeds the fade limit, or null if it never does.
export function descend(set, profile, { massKg, kmh, engineKw, tStartF = T_TOP_F, k2Factor = 1 }) {
  const mph = kmhToMph(kmh);
  const te = emergencyStopRiseF(massKg, kmh);
  let t = tStartF;
  let peak = t + te;
  let fadeAtM = peak > FADE_LIMIT_F ? 0 : null;
  let dist = 0;
  for (const seg of profile) {
    const hp = gradeBrakeHp(set, massKg, seg.grade, kmh, engineKw);
    t = stepTempF(set, t, hp, mph, seg.length_m / 1609.344 / mph, k2Factor);
    dist += seg.length_m;
    peak = Math.max(peak, t + te);
    if (fadeAtM === null && t + te > FADE_LIMIT_F) fadeAtM = dist;
  }
  return { peakF: peak, bottomF: t + te, fadeAtM };
}

// Highest constant speed (stepKmh steps) whose peak T+TE stays at or under the
// fade limit all the way down. Returns 0 if even the lowest step fails.
export function safeSpeedKmh(set, profile, opts, { maxKmh = 120, stepKmh = 1 } = {}) {
  let best = 0;
  for (let kmh = stepKmh; kmh <= maxKmh; kmh += stepKmh) {
    if (descend(set, profile, { ...opts, kmh }).peakF > FADE_LIMIT_F) break;
    best = kmh;
  }
  return best;
}
