// Builds data/corridor.json: the Mumbai-bound Mumbai-Pune Expressway descent
// past the Adoshi tunnel, as 100 m segments with smoothed grades.
//
//   node tools/build-corridor.js          # uses the cached raw data if present
//   node tools/build-corridor.js --fetch  # re-downloads it
//
// Sources: route geometry from the public OSRM server (OpenStreetMap data,
// ODbL); elevations from OpenTopoData's SRTM 30 m dataset (public domain).
// GPS altitude is never used for grade.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resample, isotonicDecreasing, movingAverage } from '../src/corridor/geo.js';

const RAW = new URL('../data/raw/', import.meta.url);
const OUT = new URL('../data/corridor.json', import.meta.url);
const STEP_M = 100;
const SMOOTH_M = 500;

// Plateau edge above the ghat -> via the Mumbai-bound Expressway carriageway -> Khalapur.
const ROUTE_URL =
  'https://router.project-osrm.org/route/v1/driving/73.3683,18.7635;73.3420,18.7700;73.2780,18.8320' +
  '?overview=full&geometries=geojson&bearings=;290,60;&continue_straight=true';

async function cached(name, fetcher) {
  const file = new URL(name, RAW);
  if (!process.argv.includes('--fetch') && existsSync(file)) return JSON.parse(await readFile(file, 'utf8'));
  const data = await fetcher();
  await mkdir(RAW, { recursive: true });
  await writeFile(file, JSON.stringify(data));
  return data;
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} from ${url}`);
  return res.json();
}

const route = await cached('osrm-route.json', () => getJson(ROUTE_URL));
const coords = route.routes[0].geometry.coordinates; // [lon, lat]
const samples = resample(coords, STEP_M);

const elevations = await cached('srtm30m.json', async () => {
  const out = [];
  for (let i = 0; i < samples.length; i += 100) {
    const batch = samples.slice(i, i + 100).map((p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).join('|');
    const body = await getJson(`https://api.opentopodata.org/v1/srtm30m?locations=${batch}`);
    out.push(...body.results.map((r) => r.elevation));
    await new Promise((r) => setTimeout(r, 1100)); // public API: 1 request per second
  }
  return out;
});
if (elevations.length !== samples.length) throw new Error('elevation count mismatch; rerun with --fetch');

// The descent: from the highest point to the first point from which the road
// falls less than 10 m more (the plain).
let top = 0;
elevations.forEach((h, i) => { if (h > elevations[top]) top = i; });
const suffixMin = elevations.map((_, i) => Math.min(...elevations.slice(i)));
const bottom = elevations.findIndex((h, i) => i > top && h - suffixMin[i] < 10);

const raw = elevations.slice(top, bottom + 1);
const smooth = movingAverage(isotonicDecreasing(raw), Math.round(SMOOTH_M / STEP_M));
const points = samples.slice(top, bottom + 1).map((p, i) => ({
  chainage_m: i * STEP_M,
  lat: +p.lat.toFixed(6),
  lon: +p.lon.toFixed(6),
  h_m: +smooth[i].toFixed(1),
  h_raw_m: raw[i],
}));
const length_m = points.at(-1).chainage_m;

// Tunnels show up as terrain well above the road; the downhill-only fit masks
// them. Report where, so the dashboard can label the Adoshi tunnel.
const tunnels = [];
points.forEach((p, i) => {
  if (p.h_raw_m - p.h_m <= 15) return;
  const last = tunnels.at(-1);
  if (last && last.to_m === p.chainage_m) last.to_m += STEP_M;
  else tunnels.push({ from_m: p.chainage_m, to_m: p.chainage_m + STEP_M });
});

const corridor = {
  id: 'mpe-adoshi-mumbai-bound',
  version: 1,
  name: 'Mumbai-Pune Expressway, Mumbai-bound descent past the Adoshi tunnel',
  sources: ['OpenStreetMap via OSRM (ODbL)', 'SRTM 30 m via OpenTopoData'],
  step_m: STEP_M,
  smoothing_m: SMOOTH_M,
  length_m,
  drop_m: +(points[0].h_m - points.at(-1).h_m).toFixed(1),
  zones: [
    { id: 'descent', kind: 'descent', from_m: 0, to_m: length_m - 1000 },
    { id: 'bottom', kind: 'bottom', from_m: length_m - 1000, to_m: length_m },
  ],
  tunnels,
  points,
};
await writeFile(OUT, JSON.stringify(corridor, null, 1));

console.log(`${corridor.length_m} m, drop ${corridor.drop_m} m, mean grade ${((corridor.drop_m / corridor.length_m) * 100).toFixed(1)}%`);
console.log('tunnels (masked):', tunnels.map((t) => `${t.from_m}-${t.to_m} m`).join(', ') || 'none');
for (let km = 0; km * 1000 < length_m; km++) {
  const a = points[km * 10];
  const b = points[Math.min(km * 10 + 10, points.length - 1)];
  const g = (a.h_m - b.h_m) / (b.chainage_m - a.chainage_m);
  console.log(`km ${km}: h ${a.h_m} m (raw ${a.h_raw_m}), grade ${(g * 100).toFixed(1)}%  ${a.lat},${a.lon}`);
}
