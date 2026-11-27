import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatNrm, parseNrm, rejectReason, ParseError } from '../src/ais140/nrm.js';

// The planning notes' sample: a live packet on a descent, 10 s timer.
const SAMPLE = {
  vendor_id: 'SIMVLT', firmware: '1.0.0', packet_type: 'NR', alert_id: '01', packet_status: 'L',
  imei: '860000000000017', reg_no: 'MH00AA0001', gps_fix: '1', date: '28112026', time: '081210',
  lat: '18.418532', lat_dir: 'N', lon: '73.843910', lon_dir: 'E', speed_kmh: '46.8',
  heading_deg: '318.4', sats: '14', altitude_m: '742.0', pdop: '1.1', hdop: '0.8',
  operator: 'SIMNET', ignition: '1', main_power: '1', main_input_v: '27.8', internal_batt_v: '4.1',
  emergency: '0', tamper: 'C', gsm: '24', mcc: '404', mnc: '90', lac: '1A2B', cell_id: '3C4D',
  din: '0001', dout: '00', ain1: '0.0', ain2: '0.0', odometer_m: '1834562', frame_no: '000412',
};

test('round trip: format then parse gives the typed event', () => {
  const line = formatNrm(SAMPLE);
  assert.match(line, /^\$,NRM,SIMVLT,.*,000412,[0-9A-F]{2}\*$/);
  const ev = parseNrm(line);
  assert.deepEqual(
    { ...ev },
    {
      schema_version: 1, device_id: '860000000000017', reg_no: 'MH00AA0001', frame_no: 412,
      packet_type: 'NR', alert_id: '01', live: true, event_ts: Date.UTC(2026, 10, 28, 8, 12, 10),
      gps_fix: true, lat: 18.418532, lon: 73.84391, speed_kmh: 46.8, heading_deg: 318.4,
      ignition: true, main_input_v: 27.8, odometer_m: 1834562, parser_ver: 'nrm-1',
    },
  );
});

test('ignition-off event and history packets', () => {
  const ev = parseNrm(formatNrm({ ...SAMPLE, packet_type: 'IF', alert_id: '08', ignition: '0', packet_status: 'H' }));
  assert.equal(ev.ignition, false);
  assert.equal(ev.live, false);
  assert.equal(ev.packet_type, 'IF');
});

test('southern and western hemispheres are negative', () => {
  const ev = parseNrm(formatNrm({ ...SAMPLE, lat_dir: 'S', lon_dir: 'W' }));
  assert.equal(ev.lat, -18.418532);
  assert.equal(ev.lon, -73.84391);
});

test('rejects malformed sentences', () => {
  const good = formatNrm(SAMPLE);
  const bad = [
    good.replace(/[0-9A-F]{2}\*$/, '00*'), // wrong checksum
    good.slice(0, -1), // no '*'
    formatNrm({ ...SAMPLE, date: '31022026' }), // 31 Feb
    formatNrm({ ...SAMPLE, imei: '123' }),
    formatNrm({ ...SAMPLE, packet_type: 'ZZ' }),
    formatNrm({ ...SAMPLE, lat: 'abc' }),
    formatNrm({ ...SAMPLE, ignition: '2' }),
    '$,NRM,too,few*',
    'garbage',
  ];
  for (const line of bad) assert.throws(() => parseNrm(line), ParseError, line);
});

test('dead-letter reasons', () => {
  const now = Date.UTC(2026, 10, 28, 8, 12, 30);
  const ev = parseNrm(formatNrm(SAMPLE));
  assert.equal(rejectReason(ev, now), null);
  assert.equal(rejectReason({ ...ev, gps_fix: false }, now), 'no gps fix');
  assert.equal(rejectReason({ ...ev, event_ts: now + 61_000 }, now), 'timestamp in the future');
  assert.equal(rejectReason({ ...ev, event_ts: now - 25 * 3600_000 }, now), 'timestamp older than 24 h');
});
