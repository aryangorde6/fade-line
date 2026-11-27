// Small geometry helpers for the corridor profile.

const R = 6371008.8; // mean Earth radius, m
const rad = (d) => (d * Math.PI) / 180;

export function haversineM(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Points every stepM metres along a [lon, lat] polyline, starting at its first point.
export function resample(coords, stepM) {
  const pts = coords.map(([lon, lat]) => ({ lat, lon }));
  const out = [pts[0]];
  let need = stepM;
  for (let i = 1; i < pts.length; i++) {
    let a = pts[i - 1];
    const b = pts[i];
    let len = haversineM(a, b);
    while (len >= need) {
      const f = need / len;
      a = { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
      out.push(a);
      len -= need;
      need = stepM;
    }
    need -= len;
  }
  return out;
}

// Closest non-increasing sequence (least squares; pool adjacent violators).
// Removes tunnel bumps, where the terrain model shows the hill above the road.
export function isotonicDecreasing(values) {
  const blocks = [];
  for (const v of values) {
    blocks.push({ sum: v, n: 1 });
    while (blocks.length > 1) {
      const [p, q] = blocks.slice(-2);
      if (p.sum / p.n >= q.sum / q.n) break;
      blocks.splice(-2, 2, { sum: p.sum + q.sum, n: p.n + q.n });
    }
  }
  return blocks.flatMap((b) => Array(b.n).fill(b.sum / b.n));
}

// Centred moving average over `width` samples, shrinking at the ends.
export function movingAverage(values, width) {
  const half = Math.floor(width / 2);
  return values.map((_, i) => {
    const lo = Math.max(0, i - half);
    const hi = Math.min(values.length, i + half + 1);
    let s = 0;
    for (let j = lo; j < hi; j++) s += values[j];
    return s / (hi - lo);
  });
}
