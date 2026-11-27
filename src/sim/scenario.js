// Simulator v1: several trucks down the corridor, each on its own timer, merged
// into one stream in event-time order. Per truck:
//   - a packet every cadence_s, like an AIS-140 box;
//   - an ignition-off event packet (type IF, alert 08) at the moment the
//     ignition goes off, then timer packets with the ignition off (the box is
//     set to the same interval with the ignition off, so the twin stays fed);
//   - no GPS fix inside tunnels: the box repeats its last fixed position with
//     speed 0 and gps_fix 0 (the parser sends those rows to the DLQ, and the
//     twin bridges the gap from the fixes on either side).
import { pointAt } from '../corridor/corridor.js';
import { packetLine } from './truck.js';

function* truckPackets(corridor, truck, { startMs, cadenceS, speedKmh, ignitionOffAtM = null, tunnels = [] }) {
  const mps = speedKmh / 3.6;
  const inTunnel = (s) => tunnels.some((t) => s >= t.from_m && s < t.to_m);
  let frame = 1;
  let lastFix = pointAt(corridor, 0);
  let ignition = true;
  for (let k = 0, s = 0; s <= corridor.length_m; k++, s = k * mps * cadenceS) {
    const event_ts = startMs + k * cadenceS * 1000;
    // The ignition-off event, sent when it happens (between two timer packets).
    if (ignition && ignitionOffAtM != null && s >= ignitionOffAtM) {
      ignition = false;
      const ts = startMs + Math.round((ignitionOffAtM / mps) * 1000);
      const at = pointAt(corridor, ignitionOffAtM);
      yield { event_ts: ts, imei: truck.imei, line: packetLine(truck, at, { event_ts: ts, speed_kmh: speedKmh, ignition, packet_type: 'IF', alert_id: '08', frame_no: frame++, odometer_m: ignitionOffAtM }) };
    }
    const fix = !inTunnel(s);
    const at = fix ? pointAt(corridor, s) : lastFix;
    if (fix) lastFix = at;
    yield { event_ts, imei: truck.imei, line: packetLine(truck, at, { event_ts, speed_kmh: fix ? speedKmh : 0, ignition, gps_fix: fix, frame_no: frame++, odometer_m: s }) };
  }
}

// plan: config/demo.json; fleet: Map imei → truck record. Returns every packet
// of the run sorted by event time (a stable sort keeps each truck's order).
export function scenario(corridor, plan, fleet, { startMs, tunnels = [] }) {
  const all = [];
  for (const t of plan.trucks) {
    const rec = fleet.get(t.imei);
    if (!rec) throw new Error(`scenario: ${t.imei} is not in the fleet`);
    all.push(...truckPackets(corridor, { imei: t.imei, reg_no: rec.reg_no }, {
      startMs: startMs + t.start_s * 1000, cadenceS: plan.cadence_s, speedKmh: t.speed_kmh, ignitionOffAtM: t.ignition_off_at_m ?? null, tunnels,
    }));
  }
  return all.sort((a, b) => a.event_ts - b.event_ts);
}

// When a run of durationMs is played speedup times faster from nowMs, the
// start time that keeps every packet at or behind the wall clock when sent:
// start + x <= now + x / speedup for every x in [0, duration].
export function backdatedStart(durationMs, speedup, nowMs) {
  return nowMs - Math.ceil(durationMs * (1 - 1 / speedup));
}
