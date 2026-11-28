// The brake twin as a pure state machine: one zoned event in, one brake-state
// record out (or null for a duplicate). Per truck it keeps four temperatures,
// a main track (engine braking while the ignition is on) and a shadow "if
// coasting" track (no engine braking), each under both calibrations, and from
// them projects the descent ahead. It emits numbers only: the rules stage and
// the screen decide what they mean.
import { SETS, T_TOP_F, FADE_LIMIT_F, emergencyStopRiseF, stepBetweenFixes, descend, safeSpeedKmh } from '../physics/gsrs.js';
import { pointAt, profileAhead } from '../corridor/corridor.js';

export const TWIN_VER = 'twin-1';
export const POSTED_KMH = 40; // heavy vehicles on the ghat section
const START_ZONE_M = 1000; // a first fix this close to the top starts at T_TOP_F
const NEW_RUN_BACK_M = 2000; // jumping this far back up the road starts a new descent
const LOOKAHEAD_MIN_KMH = 5; // below this the tracker's speed is noise
const SAFE_STEP_KMH = 5;
const RECENT = 64; // per-truck duplicate memory
const r0 = Math.round;

export function loadFleet(spec) {
  return new Map(spec.trucks.map((t) => [t.imei, t]));
}

// The road from `from` to `to` as profile segments.
function profileBetween(c, from, to) {
  const out = [];
  let left = to - from;
  for (const seg of profileAhead(c, from)) {
    if (left <= 0) break;
    out.push({ length_m: Math.min(seg.length_m, left), grade: seg.grade });
    left -= seg.length_m;
  }
  return out;
}

// runId names this process's run (its start time), so a restart is visible
// downstream: the first new state after a restart carries a new twin_run.
export function createTwin({ corridor: c, fleet, now = () => Date.now(), runId = null }) {
  const trucks = new Map();

  function start(ev, fix, truck) {
    const k2Factor = (10 / truck.wheel_ends) * truck.condition;
    const temps = { main: {}, coast: {} };
    const backfilled = fix.chainage_m > START_ZONE_M;
    for (const set of ['F80', 'UPD']) {
      if (!backfilled) {
        temps.main[set] = temps.coast[set] = T_TOP_F;
        continue;
      }
      // First seen mid-descent (a late join or a restart without history):
      // assume it came down from the top at no less than the posted speed,
      // which errs hot.
      const road = profileBetween(c, 0, fix.chainage_m);
      const kmh = Math.max(fix.kmh, POSTED_KMH);
      const run = (engineKw) => descend(SETS[set], road, { massKg: truck.mass_kg, kmh, engineKw, k2Factor }).bottomF
        - emergencyStopRiseF(truck.mass_kg, kmh); // descend adds the emergency-stop margin; the state holds T alone
      temps.main[set] = run(fix.ignition ? truck.engine_brake_kw : 0);
      temps.coast[set] = run(0);
    }
    return { descent_id: `${ev.device_id}:${c.id}:${ev.event_ts}`, seq: 0, k2Factor, temps, backfilled, last: fix, recent: [], off: false };
  }

  function project(st, fix, truck) {
    const road = profileAhead(c, fix.chainage_m);
    const kmh = Math.max(fix.kmh, LOOKAHEAD_MIN_KMH);
    const engine = fix.ignition ? truck.engine_brake_kw : 0;
    const opts = (set, track) => ({
      massKg: truck.mass_kg, engineKw: track === 'coast' ? 0 : engine, tStartF: st.temps[track][set], k2Factor: st.k2Factor,
    });
    const hi = descend(SETS.F80, road, { ...opts('F80', 'main'), kmh });
    const lo = descend(SETS.UPD, road, { ...opts('UPD', 'main'), kmh });
    const coast = descend(SETS.F80, road, { ...opts('F80', 'coast'), kmh });
    const at = (d) => (d == null ? null : r0(fix.chainage_m + d));
    const mps = kmh / 3.6;
    const fadeHi = at(hi.fadeAtM);
    return {
      t_now_lo_f: r0(st.temps.main.UPD),
      t_now_hi_f: r0(st.temps.main.F80),
      peak_lo_f: r0(lo.peakF),
      peak_hi_f: r0(hi.peakF),
      t_bottom_lo_f: r0(lo.bottomF),
      t_bottom_hi_f: r0(hi.bottomF),
      fade_at_lo_m: at(lo.fadeAtM),
      fade_at_hi_m: fadeHi,
      coast_peak_hi_f: r0(coast.peakF),
      coast_fade_at_hi_m: at(coast.fadeAtM),
      safe_kmh: safeSpeedKmh(SETS.F80, road, opts('F80', 'main'), { maxKmh: POSTED_KMH, stepKmh: SAFE_STEP_KMH }),
      safe_upd_kmh: safeSpeedKmh(SETS.UPD, road, opts('UPD', 'main'), { maxKmh: POSTED_KMH, stepKmh: SAFE_STEP_KMH }),
      eta_bottom_s: r0((c.length_m - fix.chainage_m) / mps),
      eta_fade_s: fadeHi == null ? null : r0((fadeHi - fix.chainage_m) / mps),
    };
  }

  function apply(ev) {
    const truck = fleet.get(ev.device_id);
    const base = {
      schema_version: 1, device_id: ev.device_id, reg_no: ev.reg_no, label: truck?.label ?? null, truck_desc: truck?.desc ?? null,
      corridor_id: c.id, event_ts: ev.event_ts, sent_ts: ev.sent_ts ?? null, decided_ts: now(), packet_type: ev.packet_type, live: ev.live,
      lat: ev.lat, lon: ev.lon, speed_kmh: ev.speed_kmh, ignition: ev.ignition, chainage_m: ev.chainage_m,
      zone_kind: ev.zone_kind, mass_kg: truck?.mass_kg ?? null, fade_limit_f: FADE_LIMIT_F, late: false, twin_ver: TWIN_VER, twin_run: runId,
    };
    if (!truck) return { ...base, model_status: 'NO_MASTER' };

    let st = trucks.get(ev.device_id);
    const dup = `${ev.frame_no}|${ev.packet_type}|${ev.event_ts}`;
    if (st?.recent.includes(dup)) return null;

    if (!ev.on_corridor) {
      if (st) st.off = true;
      return { ...base, model_status: 'OFF_CORRIDOR', off_reason: ev.off_reason, descent_id: st?.descent_id ?? null };
    }

    const fix = { t_s: ev.event_ts / 1000, kmh: ev.speed_kmh, chainage_m: ev.chainage_m, h_m: pointAt(c, ev.chainage_m).h_m, ignition: ev.ignition };
    let late = false;
    if (!st || st.off || fix.chainage_m < st.last.chainage_m - NEW_RUN_BACK_M) {
      st = start(ev, fix, truck);
      trucks.set(ev.device_id, st);
    } else if (fix.t_s < st.last.t_s) {
      late = true; // history or reordered: never changes the heat
    } else if (fix.t_s === st.last.t_s) {
      st.last.ignition = fix.ignition; // same second (an event packet and a timer packet): no time passed, no heat
    } else {
      // GPS jitter can put a fix slightly behind the last one: no negative distance.
      if (fix.chainage_m < st.last.chainage_m) {
        fix.chainage_m = st.last.chainage_m;
        fix.h_m = st.last.h_m;
      }
      const a = st.last;
      for (const set of ['F80', 'UPD']) {
        st.temps.main[set] = stepBetweenFixes(SETS[set], st.temps.main[set], truck.mass_kg, a, fix, a.ignition ? truck.engine_brake_kw : 0, st.k2Factor);
        st.temps.coast[set] = stepBetweenFixes(SETS[set], st.temps.coast[set], truck.mass_kg, a, fix, 0, st.k2Factor);
      }
      st.last = fix;
    }
    st.recent.push(dup);
    if (st.recent.length > RECENT) st.recent.shift();
    st.seq++;
    return {
      ...base,
      chainage_m: late ? ev.chainage_m : fix.chainage_m,
      late,
      model_status: st.backfilled ? 'BACKFILLED' : 'OK',
      descent_id: st.descent_id,
      seq: st.seq,
      ...project(st, late ? st.last : fix, truck),
    };
  }

  return { apply };
}
