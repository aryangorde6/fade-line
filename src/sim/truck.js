// Simulator v0: one truck driving the corridor at constant speed, reporting on
// a fixed timer like an AIS-140 box with the ignition on. Yields
// { event_ts, line } pairs; sending them somewhere is the caller's job.
//
// Later versions add the hidden truth model (mass, brakes, engine brake),
// engine-off events, GPS noise, tunnel gaps with history packets and fleets.
import { formatNrm } from '../ais140/nrm.js';
import { pointAt } from '../corridor/corridor.js';

const pad = (n, w) => String(n).padStart(w, '0');

function utcFields(ms) {
  const d = new Date(ms);
  return {
    date: pad(d.getUTCDate(), 2) + pad(d.getUTCMonth() + 1, 2) + d.getUTCFullYear(),
    time: pad(d.getUTCHours(), 2) + pad(d.getUTCMinutes(), 2) + pad(d.getUTCSeconds(), 2),
  };
}

// gps_fix false = no satellite fix (in a tunnel): the box repeats its last
// position with speed 0, as trackers do.
export function packetLine(truck, at, { event_ts, speed_kmh, ignition = true, packet_type = 'NR', alert_id = '01', live = true, gps_fix = true, frame_no, odometer_m }) {
  return formatNrm({
    vendor_id: 'SIMVLT', firmware: '0.1.0', packet_type, alert_id, packet_status: live ? 'L' : 'H',
    imei: truck.imei, reg_no: truck.reg_no, gps_fix: gps_fix ? '1' : '0', ...utcFields(event_ts),
    lat: Math.abs(at.lat).toFixed(6), lat_dir: at.lat < 0 ? 'S' : 'N',
    lon: Math.abs(at.lon).toFixed(6), lon_dir: at.lon < 0 ? 'W' : 'E',
    speed_kmh: speed_kmh.toFixed(1), heading_deg: at.heading_deg.toFixed(1), sats: gps_fix ? '14' : '0',
    altitude_m: at.h_m.toFixed(1), pdop: gps_fix ? '1.1' : '99.9', hdop: gps_fix ? '0.8' : '99.9', operator: 'SIMNET',
    ignition: ignition ? '1' : '0', main_power: '1', main_input_v: ignition ? '27.8' : '25.1',
    internal_batt_v: '4.1', emergency: '0', tamper: 'C', gsm: '24', mcc: '404', mnc: '90',
    lac: '0', cell_id: '0', ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`nmr${i + 1}`, '0'])),
    din: ignition ? '0001' : '0000', dout: '00', ain1: '0.0', ain2: '0.0',
    odometer_m: String(Math.round(odometer_m)), frame_no: pad(frame_no, 6),
  });
}

export function* drive(corridor, truck, { startMs, cadenceS = 10, speedKmh = 40, fromM = 0 }) {
  if (!(cadenceS > 0) || !(speedKmh > 0)) throw new Error('cadence and speed must be positive');
  const stepM = (speedKmh / 3.6) * cadenceS;
  for (let k = 0, s = fromM; s <= corridor.length_m; k++, s += stepM) {
    const event_ts = startMs + k * cadenceS * 1000;
    const line = packetLine(truck, pointAt(corridor, s), {
      event_ts, speed_kmh: speedKmh, frame_no: (truck.first_frame ?? 1) + k, odometer_m: (truck.odometer_m ?? 0) + s - fromM,
    });
    yield { event_ts, line };
  }
}
