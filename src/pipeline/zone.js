// The zone stage as a pure function: stamp a typed event with where it is on
// the corridor (chainage, zone), or why it is not on it.
import { snap } from '../corridor/corridor.js';

const r1 = (x) => Math.round(x * 10) / 10;

export function zoneEvent(c, ev) {
  const s = snap(c, ev);
  return {
    ...ev,
    corridor_id: c.id,
    corridor_ver: c.version,
    on_corridor: s.ok,
    chainage_m: s.ok ? r1(s.chainage_m) : null,
    offset_m: s.ok ? r1(s.offset_m) : null,
    zone_id: s.ok ? s.zone_id : null,
    zone_kind: s.ok ? s.zone_kind : 'none',
    off_reason: s.ok ? null : s.reason,
  };
}
