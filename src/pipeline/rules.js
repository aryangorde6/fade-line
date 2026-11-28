// The rules stage as a pure state machine: brake-state records in, alert
// records out. The twin only computes numbers; every decision (what counts as
// fade risk, how long overspeed must last) is here, from config/rules.json.
// Episode IDs are deterministic (descent, rule, count), so a replay after a
// restart produces the same IDs and the backend drops the repeats.

const ACTIVE = new Set(['OK', 'BACKFILLED']);
const km = (m) => (m / 1000).toFixed(1);
const min = (s) => Math.max(1, Math.round(s / 60));

export function loadRules(fileJson, env = process.env) {
  const cfg = env.RULES_JSON ? JSON.parse(env.RULES_JSON) : fileJson;
  for (const k of ['engine_off', 'fade_risk', 'overspeed']) if (!cfg[k]) throw new Error(`rules: missing ${k}`);
  if (!(cfg.fade_limit_f > 0) || !Array.isArray(cfg.zones)) throw new Error('rules: fade_limit_f and zones are required');
  if (!['safe_kmh', 'safe_upd_kmh'].includes(cfg.overspeed.against)) throw new Error('rules: overspeed.against must be safe_kmh or safe_upd_kmh');
  return cfg;
}

function message(rule, s, cfg, lengthLeft) {
  const toBottom = `${km(lengthLeft)} km / ${min(s.eta_bottom_s ?? 0)} min to the bottom`;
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

  function alert(t, s, rule, state) {
    if (state === 'FIRING') t.count[rule] = (t.count[rule] ?? 0) + 1;
    t.active[rule] = state === 'FIRING';
    const key = rule.toLowerCase();
    const left = (corridorLengthM ?? 0) - (s.chainage_m ?? 0);
    return {
      schema_version: 1, episode_id: `${s.descent_id}:${rule}:${t.count[rule]}`, rule, state,
      severity: cfg[key].severity, device_id: s.device_id, reg_no: s.reg_no, label: s.label,
      corridor_id: s.corridor_id, descent_id: s.descent_id, event_ts: s.event_ts, sent_ts: s.sent_ts ?? null, decided_ts: now(), late: s.late,
      chainage_m: s.chainage_m, speed_kmh: s.speed_kmh, safe_kmh: s.safe_kmh, peak_lo_f: s.peak_lo_f, peak_hi_f: s.peak_hi_f,
      fade_at_hi_m: s.fade_at_hi_m, eta_fade_s: s.eta_fade_s, eta_bottom_s: s.eta_bottom_s,
      message: state === 'FIRING' ? message(rule, s, cfg, left) : null, rules_ver: cfg.version,
    };
  }

  function apply(s) {
    if (!ACTIVE.has(s.model_status) || !cfg.zones.includes(s.zone_kind)) return [];
    const t = truckState(s);
    const id = `${s.event_ts}|${s.packet_type}|${s.late ? 1 : 0}`;
    if (t.recent.includes(id)) return []; // a replayed or repeated record
    t.recent.push(id);
    if (t.recent.length > 64) t.recent.shift();
    const out = [];

    // ENGINE_OFF: on the packet itself; a late (history) packet still fires.
    const eo = cfg.engine_off;
    if (eo.enabled && !t.active.ENGINE_OFF && s.ignition === false && s.speed_kmh >= eo.min_speed_kmh) {
      out.push(alert(t, s, 'ENGINE_OFF', 'FIRING'));
    } else if (t.active.ENGINE_OFF && s.ignition === true && !s.late && s.event_ts > t.last_ts) {
      out.push(alert(t, s, 'ENGINE_OFF', 'CLEARED'));
    }

    if (s.late || s.event_ts <= t.last_ts) return out; // the rest use live, in-order states only
    t.last_ts = s.event_ts;

    // FADE_RISK: both calibrations past the limit for N fixes in a row.
    const fr = cfg.fade_risk;
    const red = s.peak_lo_f > cfg.fade_limit_f && s.peak_hi_f > cfg.fade_limit_f;
    t.on = red ? t.on + 1 : 0;
    t.off = red ? 0 : t.off + 1;
    if (fr.enabled && !t.active.FADE_RISK && t.on >= fr.fire_after_fixes) out.push(alert(t, s, 'FADE_RISK', 'FIRING'));
    else if (t.active.FADE_RISK && t.off >= fr.clear_after_fixes) out.push(alert(t, s, 'FADE_RISK', 'CLEARED'));

    // OVERSPEED: faster than the safe speed named by `against` (plus tolerance)
    // for for_s seconds of event time.
    const os = cfg.overspeed;
    const limit = s[os.against];
    const over = Number.isFinite(limit) && s.speed_kmh > limit + os.tolerance_kmh;
    t.overSince = over ? (t.overSince ?? s.event_ts) : null;
    t.underSince = over ? null : (t.underSince ?? s.event_ts);
    if (os.enabled && !t.active.OVERSPEED && over && s.event_ts - t.overSince >= os.for_s * 1000) {
      out.push(alert(t, s, 'OVERSPEED', 'FIRING'));
    } else if (t.active.OVERSPEED && !over && s.event_ts - t.underSince >= os.clear_s * 1000) {
      out.push(alert(t, s, 'OVERSPEED', 'CLEARED'));
    }
    return out;
  }

  return { apply };
}
