// A corridor is one carriageway of one ghat road, in its direction of travel:
// points { lat, lon, h_m } (h_m from the smoothed terrain profile, never GPS
// altitude) plus named zones by chainage (metres from the first point).
//
// Geometry uses a flat local projection around the first point. Over a ~13 km
// descent the error is far below GPS noise.

const EARTH_R = 6371008.8;
const DEG = Math.PI / 180;
const ZONE_KINDS = new Set(['approach', 'descent', 'layby', 'bottom', 'legit_stop']);

export const SNAP_MAX_OFFSET_M = 30;
export const SNAP_MAX_HEADING_DIFF = 30;
// Below this speed the tracker's heading is unreliable (often 0 at standstill).
export const HEADING_MIN_SPEED_KMH = 5;

const toXY = (lat0, lon0, lat, lon) => ({
  x: (lon - lon0) * DEG * EARTH_R * Math.cos(lat0 * DEG),
  y: (lat - lat0) * DEG * EARTH_R,
});
const bearingDeg = (dx, dy) => (Math.atan2(dx, dy) / DEG + 360) % 360;
const headingDiff = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

export function loadCorridor(spec) {
  if (!spec || !Array.isArray(spec.points) || spec.points.length < 2) throw new Error('corridor needs at least 2 points');
  const { lat: lat0, lon: lon0 } = spec.points[0];
  // chainage_m is distance along the road (it curves between points); when a
  // spec omits it, the straight-line distance between points is used instead.
  const pts = [];
  let chord = 0;
  spec.points.forEach(({ lat, lon, h_m, chainage_m }, i) => {
    if (![lat, lon, h_m].every(Number.isFinite)) throw new Error(`corridor point ${i} is not numeric`);
    const { x, y } = toXY(lat0, lon0, lat, lon);
    if (i > 0) chord += Math.hypot(x - pts[i - 1].x, y - pts[i - 1].y);
    const s = Number.isFinite(chainage_m) ? chainage_m : chord;
    if (i > 0 && !(s > pts[i - 1].chainage_m)) throw new Error(`corridor chainage not increasing at point ${i}`);
    pts.push({ lat, lon, h_m, x, y, chainage_m: s });
  });
  const segments = pts.slice(1).map((b, i) => {
    const a = pts[i];
    const len = b.chainage_m - a.chainage_m;
    return { a, b, len, chord: Math.hypot(b.x - a.x, b.y - a.y), bearing: bearingDeg(b.x - a.x, b.y - a.y), grade: (a.h_m - b.h_m) / len };
  });
  const length_m = pts.at(-1).chainage_m;
  const zones = (spec.zones ?? []).map((z) => {
    if (!ZONE_KINDS.has(z.kind)) throw new Error(`unknown zone kind ${z.kind}`);
    if (!(z.from_m >= 0 && z.to_m > z.from_m && z.to_m <= length_m)) throw new Error(`zone ${z.id} is outside the corridor`);
    return { ...z };
  });
  return { id: spec.id, version: spec.version, name: spec.name, lat0, lon0, points: pts, segments, zones, length_m };
}

// Where the road is at a given chainage (clamped to the corridor's ends).
// grade is downhill-positive (fall per metre), as the brake model expects.
export function pointAt(c, chainage_m) {
  const s = Math.min(Math.max(chainage_m, 0), c.length_m);
  const seg = c.segments.find((g) => s <= g.b.chainage_m) ?? c.segments.at(-1);
  const t = (s - seg.a.chainage_m) / seg.len;
  return {
    chainage_m: s,
    lat: seg.a.lat + t * (seg.b.lat - seg.a.lat),
    lon: seg.a.lon + t * (seg.b.lon - seg.a.lon),
    h_m: seg.a.h_m + t * (seg.b.h_m - seg.a.h_m),
    heading_deg: seg.bearing,
    grade: seg.grade,
  };
}

// The road from chainage_m to the bottom, as brake-model profile segments.
export function profileAhead(c, chainage_m) {
  const out = [];
  for (const g of c.segments) {
    if (g.b.chainage_m <= chainage_m) continue;
    const from = Math.max(chainage_m, g.a.chainage_m);
    out.push({ length_m: g.b.chainage_m - from, grade: g.grade });
  }
  return out;
}

export function zoneAt(c, chainage_m) {
  // Narrower zones (a lay-by inside the descent) win over the wide ones around them.
  const hits = c.zones.filter((z) => chainage_m >= z.from_m && chainage_m < z.to_m);
  hits.sort((p, q) => (p.to_m - p.from_m) - (q.to_m - q.from_m));
  return hits[0] ?? { id: null, kind: 'none' };
}

// Snap a GPS fix to the corridor. Returns { ok: true, chainage_m, offset_m, zone_id, zone_kind }
// or { ok: false, reason } when the fix is too far from the road or heading the
// other way (the opposite carriageway). Among road pieces within the offset gate
// it takes the nearest whose direction matches the heading, so bends still snap.
export function snap(c, { lat, lon, heading_deg, speed_kmh }) {
  const p = toXY(c.lat0, c.lon0, lat, lon);
  const near = [];
  for (const seg of c.segments) {
    const dx = seg.b.x - seg.a.x;
    const dy = seg.b.y - seg.a.y;
    const t = Math.min(Math.max(((p.x - seg.a.x) * dx + (p.y - seg.a.y) * dy) / (seg.chord * seg.chord), 0), 1);
    const offset = Math.hypot(p.x - (seg.a.x + t * dx), p.y - (seg.a.y + t * dy));
    if (offset <= SNAP_MAX_OFFSET_M) near.push({ offset, seg, chainage: seg.a.chainage_m + t * seg.len });
  }
  if (!near.length) return { ok: false, reason: 'off_corridor' };
  const headingKnown = Number.isFinite(heading_deg) && speed_kmh >= HEADING_MIN_SPEED_KMH;
  const fits = headingKnown ? near.filter((n) => headingDiff(heading_deg, n.seg.bearing) <= SNAP_MAX_HEADING_DIFF) : near;
  if (!fits.length) return { ok: false, reason: 'wrong_direction' };
  const best = fits.reduce((a, b) => (b.offset < a.offset ? b : a));
  const zone = zoneAt(c, best.chainage);
  return { ok: true, chainage_m: best.chainage, offset_m: best.offset, zone_id: zone.id, zone_kind: zone.kind };
}
