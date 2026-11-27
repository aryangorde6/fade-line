// What the backend remembers: the latest packet and twin state per truck, and
// the recent alerts. At-least-once delivery upstream means duplicates arrive;
// they are recognised here and not broadcast twice.

export const KINDS = new Set(['event', 'state', 'alert', 'police']);

const MAX_SEEN = 50_000;
const MAX_TRUCKS = 5_000;
const MAX_ALERTS = { alert: 100, police: 50 };

function dedupeKey(kind, key, v) {
  if (kind === 'event') return `e|${v.device_id}|${v.frame_no}|${v.packet_type}|${v.event_ts}`;
  // Keyed by the fix, not by seq, so a twin that restarts and replays is deduped too.
  if (kind === 'state') return `s|${v.device_id}|${v.event_ts}|${v.packet_type ?? ''}|${v.late ? 1 : 0}`;
  return `${kind}|${v.episode_id ?? `${key}|${v.event_ts}`}|${v.state ?? ''}`; // FIRING and CLEARED are both kept
}

// A record is {kind, key, value}. Returns null if it is acceptable, else why not.
export function invalid(r) {
  if (!r || typeof r !== 'object') return 'not an object';
  if (!KINDS.has(r.kind)) return 'unknown kind';
  if (r.key != null && (typeof r.key !== 'string' || r.key.length > 256)) return 'bad key';
  const v = r.value;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'value must be an object';
  if ((r.kind === 'event' || r.kind === 'state') && typeof v.device_id !== 'string') return 'missing device_id';
  if (!Number.isFinite(v.event_ts)) return 'missing event_ts';
  return null;
}

export function createStore() {
  const seen = new Map(); // insertion-ordered, so the oldest is evicted first
  const trucks = new Map();
  const lists = { alert: [], police: [] };

  function remember(id) {
    if (seen.has(id)) return false;
    seen.set(id, true);
    if (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value);
    return true;
  }

  // Returns true if the record is new (and so should be broadcast).
  function apply({ kind, key, value }) {
    if (!remember(dedupeKey(kind, key, value))) return false;
    if (kind === 'event' || kind === 'state') {
      let t = trucks.get(value.device_id);
      if (!t) {
        if (trucks.size >= MAX_TRUCKS) return true; // still broadcast, just not kept
        t = { event: null, state: null };
        trucks.set(value.device_id, t);
      }
      // A late or history packet never moves the truck backwards.
      if (!t[kind] || value.event_ts >= t[kind].event_ts) t[kind] = value;
    } else {
      const list = lists[kind];
      list.push(value);
      if (list.length > MAX_ALERTS[kind]) list.shift();
    }
    return true;
  }

  const snapshot = () => ({
    trucks: Object.fromEntries(trucks),
    alerts: [...lists.alert],
    police: [...lists.police],
  });

  return { apply, snapshot, size: () => trucks.size };
}
