// The rules stage as a pure state machine: brake-state records in, alert
// records out. The twin only computes numbers; every decision (what counts as
// fade risk, how long overspeed must last) is here, from config/rules.json.
// Episode IDs are deterministic (descent, rule, count), so a replay after a
// restart produces the same IDs and the backend drops the repeats.
// Two audiences: the fleet desk gets ENGINE_OFF, FADE_RISK and OVERSPEED; the
// traffic post at the bottom of the ghat gets HOT_TRUCK_INBOUND, only for a
// truck still hot when it is a few minutes out. Each record says its audience,
// and the stage routes it to that audience's topic.

const ACTIVE = new Set(['OK', 'BACKFILLED']);
const km = (m) => (m / 1000).toFixed(1);
const min = (s) => Math.max(1, Math.round(s / 60));

export function loadRules(fileJson, env = process.env) {
  const cfg = env.RULES_JSON ? JSON.parse(env.RULES_JSON) : fileJson;
  for (const k of ['engine_off', 'fade_risk', 'overspeed']) if (!cfg[k]) throw new Error(`rules: missing ${k}`);
  if (!(cfg.fade_limit_f > 0) || !Array.isArray(cfg.zones)) throw new Error('rules: fade_limit_f and zones are required');
  if (cfg.clear_only_zones != null && !Array.isArray(cfg.clear_only_zones)) throw new Error('rules: clear_only_zones must be a list');
  if (!['safe_kmh', 'safe_upd_kmh'].includes(cfg.overspeed.against)) throw new Error('rules: overspeed.against must be safe_kmh or safe_upd_kmh');
  const p = cfg.police;
  if (p && (!Array.isArray(p.zones) || !Array.isArray(p.when) || !(p.within_s > 0) || !(p.clear_within_m >= 0))) {
    throw new Error('rules: police needs zones, when, within_s and clear_within_m');
  }
  return cfg;
}

const WHY = { FADE_RISK: 'brakes past the fade limit under both calibrations', ENGINE_OFF: 'ignition off, no engine braking' };

function message(rule, s, cfg, lengthLeft, reasons) {
  const toBottom = `${km(lengthLeft)} km / ${min(s.eta_bottom_s ?? 0)} min to the bottom`;
  if (rule === 'HOT_TRUCK_INBOUND') {
    const t = s.mass_kg ? `, ${Math.round(s.mass_kg / 1000)} t` : '';
    return `Hot truck inbound to the bottom of the ghat: truck ${s.label ?? s.device_id}${t}, ${reasons.map((r) => WHY[r] ?? r).join('; ')}. `
      + `About ${min(s.eta_bottom_s)} min out at ${Math.round(s.speed_kmh)} km/h. Keep the bottom clear: hold traffic at the merge, `
      + 'move stopped vehicles off the carriageway.';
  }
  if (rule === 'ENGINE_OFF') {
    return 'Ignition off while moving on the descent: usually coasting in neutral with the engine stopped. '
      + `No engine braking, no air refill, often no ABS. ${toBottom}. Call: "Key on, engine on, gear in."`;
  }
  if (rule === 'FADE_RISK') {
    const at = s.fade_at_hi_m == null ? 'ahead' : `from km ${km(s.fade_at_hi_m)}`;
    return `Brakes projected past ${cfg.fade_limit_f} °F under both calibrations, ${at}. `
      + (s.safe_kmh > 0 ? `Slow to ${s.safe_kmh} km/h.` : 'Stop at the next lay-by and let the brakes cool.');
  }
  return `${Math.round(s.speed_kmh)} km/h: faster than even the optimistic calibration allows for this truck's brake heat `
    + `(${s[cfg.overspeed.against]} km/h). Slow to ${s.safe_kmh} km/h.`;
}

export function createRules(cfg, { corridorLengthM, now = () => Date.now() } = {}) {
  const trucks = new Map();

  function truckState(s) {
    let t = trucks.get(s.device_id);
    if (!t || t.descent_id !== s.descent_id) {
      t = { descent_id: s.descent_id, last_ts: -Infinity, recent: [], count: {}, active: {}, on: 0, off: 0, overSince: null, underSince: null };
      trucks.set(s.device_id, t);
    }
    return t;
  }

  function alert(t, s, rule, state, reasons = []) {
    if (state === 'FIRING') t.count[rule] = (t.count[rule] ?? 0) + 1;
    t.active[rule] = state === 'FIRING';
    const police = rule === 'HOT_TRUCK_INBOUND';
    const left = (corridorLengthM ?? 0) - (s.chainage_m ?? 0);
    return {
      schema_version: 1, episode_id: `${s.descent_id}:${rule}:${t.count[rule]}`, rule, state, audience: police ? 'police' : 'fleet',
      severity: (police ? cfg.police : cfg[rule.toLowerCase()]).severity, device_id: s.device_id, reg_no: s.reg_no, label: s.label, mass_kg: s.mass_kg ?? null,
      corridor_id: s.corridor_id, descent_id: s.descent_id, event_ts: s.event_ts, sent_ts: s.sent_ts ?? null, decided_ts: now(), late: s.late,
      chainage_m: s.chainage_m, speed_kmh: s.speed_kmh, safe_kmh: s.safe_kmh, peak_lo_f: s.peak_lo_f, peak_hi_f: s.peak_hi_f,
      fade_at_hi_m: s.fade_at_hi_m, eta_fade_s: s.eta_fade_s, eta_bottom_s: s.eta_bottom_s,
      t_now_lo_f: s.t_now_lo_f, t_now_hi_f: s.t_now_hi_f, reasons,
      message: state === 'FIRING' ? message(rule, s, cfg, left, reasons) : null, rules_ver: cfg.version,
    };
  }

  // HOT_TRUCK_INBOUND: a fleet rule (FADE_RISK, ENGINE_OFF) is still firing when
  // the truck is within_s from the bottom. Cleared when the truck reaches the end
  // of the corridor (reasons kept), or stands down if the fleet rules clear first
  // (no reasons): the traffic post's log tells the two apart that way.
  function police(t, s, out) {
    const p = cfg.police;
    const hot = p.when.filter((r) => t.active[r]);
    const left = (corridorLengthM ?? 0) - (s.chainage_m ?? 0);
    const near = Number.isFinite(s.eta_bottom_s) && s.eta_bottom_s <= p.within_s;
    if (!t.active.HOT_TRUCK_INBOUND && hot.length && near && left > p.clear_within_m) {
      t.policeWhy = hot;
      out.push(alert(t, s, 'HOT_TRUCK_INBOUND', 'FIRING', hot));
    } else if (t.active.HOT_TRUCK_INBOUND && left <= p.clear_within_m) {
      // Arrived: keeps the reasons it fired with, even if the fleet alerts cleared on this same fix.
      out.push(alert(t, s, 'HOT_TRUCK_INBOUND', 'CLEARED', t.policeWhy ?? hot));
    } else if (t.active.HOT_TRUCK_INBOUND && !hot.length) {
      out.push(alert(t, s, 'HOT_TRUCK_INBOUND', 'CLEARED', [])); // stood down
    }
  }

  function apply(s) {
    if (!ACTIVE.has(s.model_status)) return [];
    const main = cfg.zones.includes(s.zone_kind);
    // Past the descent (the bottom): fleet alerts may still clear there, but never fire.
    const settle = !main && (cfg.clear_only_zones ?? []).includes(s.zone_kind);
    const pol = cfg.police?.enabled && cfg.police.zones.includes(s.zone_kind);
    if (!main && !settle && !pol) return [];
    const t = truckState(s);
    const id = `${s.event_ts}|${s.packet_type}|${s.late ? 1 : 0}`;
    if (t.recent.includes(id)) return []; // a replayed or repeated record
    t.recent.push(id);
    if (t.recent.length > 64) t.recent.shift();
    const out = [];

    // ENGINE_OFF: on the packet itself; a late (history) packet still fires.
    const eo = cfg.engine_off;
    if (!main && !settle) {
      // Outside the fleet rules' zones: only the police rule runs.
    } else if (main && eo.enabled && !t.active.ENGINE_OFF && s.ignition === false && s.speed_kmh >= eo.min_speed_kmh) {
      out.push(alert(t, s, 'ENGINE_OFF', 'FIRING'));
    } else if (t.active.ENGINE_OFF && s.ignition === true && !s.late && s.event_ts > t.last_ts) {
      out.push(alert(t, s, 'ENGINE_OFF', 'CLEARED'));
    }

    if (s.late || s.event_ts <= t.last_ts) return out; // the rest use live, in-order states only
    t.last_ts = s.event_ts;
    if (!main && !settle) {
      if (pol) police(t, s, out);
      return out;
    }

    // FADE_RISK: both calibrations past the limit for N fixes in a row.
    const fr = cfg.fade_risk;
    const red = s.peak_lo_f > cfg.fade_limit_f && s.peak_hi_f > cfg.fade_limit_f;
    t.on = red ? t.on + 1 : 0;
    t.off = red ? 0 : t.off + 1;
    if (main && fr.enabled && !t.active.FADE_RISK && t.on >= fr.fire_after_fixes) out.push(alert(t, s, 'FADE_RISK', 'FIRING'));
    else if (t.active.FADE_RISK && t.off >= fr.clear_after_fixes) out.push(alert(t, s, 'FADE_RISK', 'CLEARED'));

    // OVERSPEED: faster than the safe speed named by `against` (plus tolerance)
    // for for_s seconds of event time.
    const os = cfg.overspeed;
    const limit = s[os.against];
    const over = Number.isFinite(limit) && s.speed_kmh > limit + os.tolerance_kmh;
    t.overSince = over ? (t.overSince ?? s.event_ts) : null;
    t.underSince = over ? null : (t.underSince ?? s.event_ts);
    if (main && os.enabled && !t.active.OVERSPEED && over && s.event_ts - t.overSince >= os.for_s * 1000) {
      out.push(alert(t, s, 'OVERSPEED', 'FIRING'));
    } else if (t.active.OVERSPEED && !over && s.event_ts - t.underSince >= os.clear_s * 1000) {
      out.push(alert(t, s, 'OVERSPEED', 'CLEARED'));
    }
    if (pol) police(t, s, out);
    return out;
  }

  return { apply };
}
