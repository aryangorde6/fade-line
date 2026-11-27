// AIS-140 tracker sentences, CDAC "$,NRM,..." dialect (VT140 field order).
// One sentence per line: '$,' + 52 comma-separated fields, the last being the
// checksum followed by '*'. Checksum (our reading of the dialect): XOR of every
// byte after '$,' up to and including the comma before it, as 2 hex digits.

export const PARSER_VER = 'nrm-1';

const FIELDS = [
  'header', 'vendor_id', 'firmware', 'packet_type', 'alert_id', 'packet_status', 'imei',
  'reg_no', 'gps_fix', 'date', 'time', 'lat', 'lat_dir', 'lon', 'lon_dir', 'speed_kmh',
  'heading_deg', 'sats', 'altitude_m', 'pdop', 'hdop', 'operator', 'ignition', 'main_power',
  'main_input_v', 'internal_batt_v', 'emergency', 'tamper', 'gsm', 'mcc', 'mnc', 'lac',
  'cell_id',
  ...Array.from({ length: 12 }, (_, i) => `nmr${i + 1}`),
  'din', 'dout', 'ain1', 'ain2', 'odometer_m', 'frame_no',
]; // 51 fields, then the checksum

export const PACKET_TYPES = new Set(['NR', 'EA', 'TA', 'HP', 'IN', 'IF', 'BD', 'BR', 'BL', 'HB', 'HA', 'RT', 'WD', 'OS']);

export function checksum(body) {
  let x = 0;
  for (let i = 0; i < body.length; i++) x ^= body.charCodeAt(i);
  return x.toString(16).toUpperCase().padStart(2, '0');
}

export class ParseError extends Error {}

// Build a sentence from a record of field values (missing fields become empty).
export function formatNrm(values) {
  const body = FIELDS.map((f) => (f === 'header' ? 'NRM' : values[f] ?? '')).join(',') + ',';
  return `$,${body}${checksum(body)}*`;
}

const num = (s, field) => {
  const v = Number(s);
  if (s === '' || !Number.isFinite(v)) throw new ParseError(`bad ${field}: "${s}"`);
  return v;
};

const bit = (s, field) => {
  if (s !== '0' && s !== '1') throw new ParseError(`bad ${field}: "${s}"`);
  return s === '1';
};

function utcMs(date, time) {
  if (!/^\d{8}$/.test(date) || !/^\d{6}$/.test(time)) throw new ParseError(`bad date/time: ${date} ${time}`);
  const [dd, mm, yyyy] = [date.slice(0, 2), date.slice(2, 4), date.slice(4)].map(Number);
  const [h, m, s] = [time.slice(0, 2), time.slice(2, 4), time.slice(4)].map(Number);
  const ms = Date.UTC(yyyy, mm - 1, dd, h, m, s);
  const d = new Date(ms);
  if (d.getUTCDate() !== dd || d.getUTCMonth() !== mm - 1 || h > 23 || m > 59 || s > 59) {
    throw new ParseError(`bad date/time: ${date} ${time}`);
  }
  return ms;
}

// Parse one sentence into a typed event (schema v1). Throws ParseError.
export function parseNrm(line) {
  const s = String(line).trim();
  if (s.length > 1024) throw new ParseError('too long');
  if (!s.startsWith('$,') || !s.endsWith('*')) throw new ParseError('not a $,...* sentence');
  const inner = s.slice(2, -1);
  const cut = inner.lastIndexOf(',');
  const body = inner.slice(0, cut + 1);
  const sum = inner.slice(cut + 1);
  const parts = body.slice(0, -1).split(',');
  if (parts.length !== FIELDS.length) throw new ParseError(`expected ${FIELDS.length} fields, got ${parts.length}`);
  if (sum !== checksum(body)) throw new ParseError(`checksum ${sum} != ${checksum(body)}`);

  const r = Object.fromEntries(FIELDS.map((f, i) => [f, parts[i]]));
  if (r.header !== 'NRM') throw new ParseError(`unknown header ${r.header}`);
  if (!PACKET_TYPES.has(r.packet_type)) throw new ParseError(`unknown packet type ${r.packet_type}`);
  if (!/^\d{15}$/.test(r.imei)) throw new ParseError('bad imei');
  if (r.packet_status !== 'L' && r.packet_status !== 'H') throw new ParseError('bad packet status');

  const lat = num(r.lat, 'lat') * (r.lat_dir === 'S' ? -1 : 1);
  const lon = num(r.lon, 'lon') * (r.lon_dir === 'W' ? -1 : 1);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new ParseError('lat/lon out of range');

  return {
    schema_version: 1,
    device_id: r.imei,
    reg_no: r.reg_no,
    frame_no: num(r.frame_no, 'frame_no'),
    packet_type: r.packet_type,
    alert_id: r.alert_id,
    live: r.packet_status === 'L',
    event_ts: utcMs(r.date, r.time),
    gps_fix: bit(r.gps_fix, 'gps_fix'),
    lat,
    lon,
    speed_kmh: num(r.speed_kmh, 'speed'),
    heading_deg: num(r.heading_deg, 'heading'),
    ignition: bit(r.ignition, 'ignition'),
    main_input_v: num(r.main_input_v, 'main_input_v'),
    odometer_m: num(r.odometer_m, 'odometer'),
    parser_ver: PARSER_VER,
  };
}

// Why a parsed event should go to the dead-letter topic instead, or null.
export function rejectReason(ev, nowMs) {
  if (!ev.gps_fix) return 'no gps fix';
  if (ev.event_ts > nowMs + 60_000) return 'timestamp in the future';
  if (ev.event_ts < nowMs - 24 * 3600_000) return 'timestamp older than 24 h';
  return null;
}
