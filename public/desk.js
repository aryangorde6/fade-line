// Fade Line desk view. Live from /stream (Server-Sent Events), or at /?replay a
// recorded run of the pipeline played back with its own timing. All text goes
// in through textContent and SVG through createElementNS: no HTML from data.
const SVG_NS = 'http://www.w3.org/2000/svg';
const W = 1200;
const H = 560;
const M = { l: 64, r: 96, t: 112, b: 64 }; // right margin holds the temperature scale
const ROW_Y = [34, 60, 86]; // truck chips sit in lanes above the plot, like town names on a stage profile
const CHIP_W = 66;
const CHIP_H = 22;
// Terrain and the grade strip are shaded by slope: <3 %, 3–5 %, 5–7 %, >7 %.
// Cold ground in the daylight thermal image: the steeper the pitch, the darker the grey.
const GRADE_FILL = ['#E4E7EC', '#D9DDE4', '#CCD2DB', '#BCC4D0'];
const gradeStep = (g) => (g < 3 ? 0 : g < 5 ? 1 : g < 7 ? 2 : 3);
// The screens are a daylight infrared camera: heat is the only colour. Cold
// blends into the ground and hot deepens through yellow, orange and red to
// violet, as weather maps show extreme heat. 100–800 °F across the scale puts
// the 500 °F fade limit in the red.
const HEAT = [[0, '#ECE9E2'], [0.14, '#F2DC8C'], [0.28, '#F4BC45'], [0.42, '#EE8F26'], [0.57, '#DC4A26'], [0.71, '#B5202F'], [0.86, '#7B1145'], [1, '#3B0B4C']];
const T_MIN = 100;
const T_MAX = 800;
const heatT = (f) => Math.max(0, Math.min(1, (f - T_MIN) / (T_MAX - T_MIN)));
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function heatColor(f) {
  const t = heatT(f);
  let i = 1;
  while (i < HEAT.length - 1 && HEAT[i][0] < t) i++;
  const [t0, c0] = HEAT[i - 1];
  const [t1, c1] = HEAT[i];
  const k = (t - t0) / (t1 - t0);
  const a = rgb(c0);
  const b = rgb(c1);
  return `rgb(${a.map((v, j) => Math.round(v + (b[j] - v) * k)).join(',')})`;
}
const BAND_M = 3000; // heat ribbon length behind each truck
const STALE_MS = 120_000; // event time without news before a truck leaves the screen

const $ = (id) => document.getElementById(id);
const svg = $('profile');
const STATE_INFO = {
  off: { word: 'ENGINE OFF', cls: 's-off', rank: 0 },
  red: { word: 'RED', cls: 's-red', rank: 1 },
  amber: { word: 'AMBER', cls: 's-amber', rank: 2 },
  green: { word: 'GREEN', cls: 's-green', rank: 3 },
  none: { word: 'NO MODEL', cls: 's-none', rank: 4 },
};
// The same shape per state on the profile, in the list and on cards (sprite in index.html).
const SHAPES = {
  green: 'M-7,0a7,7 0 1,0 14,0a7,7 0 1,0 -14,0',
  amber: 'M0,-8L8.5,7H-8.5Z',
  red: 'M-6.5,-6.5H6.5V6.5H-6.5Z',
  off: 'M2.9,-7L7,-2.9V2.9L2.9,7H-2.9L-7,2.9V-2.9L-2.9,-7Z',
  none: 'M-5,0a5,5 0 1,0 10,0a5,5 0 1,0 -10,0',
};
const COLOR = { off: 'var(--red)', red: 'var(--red)', amber: 'var(--amber)', green: 'var(--green)', none: 'var(--muted)' };

let corridor = null;
const trucks = new Map(); // device_id → latest brake state (or packet, before the twin has one)
const alerts = new Map(); // episode_id → latest alert record
const police = new Map(); // episode_id → latest traffic-post alert
const acked = new Set();
let twinRun = null; // the twin process's run id, from its states
let restart = null; // { run, lines: Map(device_id → text), timer }
const drawn = new Map(); // device_id → { g, band }
let selected = null;
let userPicked = false;
let lastEventTs = 0;
let lastRecordAt = 0;
let connected = false;

function node(tag, attrs = {}, parent = null, text = null) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  if (parent) parent.append(n);
  return n;
}
function html(tag, cls, text, parent) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  if (parent) parent.append(n);
  return n;
}
const km = (m) => (m / 1000).toFixed(1);
// Durations: seconds while short, then m:ss, so nobody converts 497 s in their head.
const mmss = (sec) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
const dur = (sec) => (sec < 90 ? `${Math.round(sec)} s` : mmss(sec));
const about = (sec) => (sec < 90 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`);
function ico(st, parent = null) {
  const s = document.createElementNS(SVG_NS, 'svg');
  s.setAttribute('class', `ico ${STATE_INFO[st].cls}`);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS(SVG_NS, 'use');
  u.setAttribute('href', `#i-${st}`);
  s.append(u);
  if (parent) parent.append(s);
  return s;
}
const name = (s) => `Truck ${s.label ?? '?'} (sim)`;
const tonnes = (s) => (s.mass_kg ? `${Math.round(s.mass_kg / 1000)} t` : '–');

// ---- scales --------------------------------------------------------------
let hMin = 0;
let hMax = 1;
const x = (c) => M.l + (c / corridor.length_m) * (W - M.l - M.r);
const y = (h) => M.t + ((hMax - h) / (hMax - hMin)) * (H - M.t - M.b);
function heightAt(c) {
  const p = corridor.points;
  if (c <= p[0].c) return p[0].h;
  for (let i = 1; i < p.length; i++) {
    if (c <= p[i].c) return p[i - 1].h + ((c - p[i - 1].c) / (p[i].c - p[i - 1].c)) * (p[i].h - p[i - 1].h);
  }
  return p.at(-1).h;
}
function roadPath(from, to) {
  const pts = [[from, heightAt(from)]];
  for (const p of corridor.points) if (p.c > from && p.c < to) pts.push([p.c, p.h]);
  pts.push([to, heightAt(to)]);
  return pts.map(([c, h], i) => `${i ? 'L' : 'M'}${x(c).toFixed(1)},${y(h).toFixed(1)}`).join(' ');
}

// ---- state of a truck ----------------------------------------------------
function stateOf(s) {
  const eo = [...alerts.values()].some((a) => a.device_id === s.device_id && a.descent_id === s.descent_id && a.rule === 'ENGINE_OFF' && a.state === 'FIRING');
  if (eo) return 'off';
  if (!Number.isFinite(s.peak_hi_f)) return 'none';
  if (s.peak_lo_f > s.fade_limit_f) return 'red';
  if (s.peak_hi_f > s.fade_limit_f) return 'amber';
  return 'green';
}

// ---- static drawing ------------------------------------------------------
const gradeAt = (a, b) => ((heightAt(a) - heightAt(b)) / (b - a)) * 100;
const underRoad = (a, b) => `${roadPath(a, b)} L${x(b).toFixed(1)},${H - M.b} L${x(a).toFixed(1)},${H - M.b} Z`;

function drawProfile() {
  const L = corridor.length_m;
  hMin = Math.floor((Math.min(...corridor.points.map((p) => p.h)) - 40) / 100) * 100;
  hMax = Math.ceil((Math.max(...corridor.points.map((p) => p.h)) + 20) / 100) * 100;
  const defs = node('defs', {}, svg);
  const glow = node('filter', { id: 'glow', x: '-100%', y: '-100%', width: '300%', height: '300%' }, defs);
  node('feGaussianBlur', { stdDeviation: 5 }, glow);
  svg.heatGrad = node('linearGradient', { id: 'heat-ahead', gradientUnits: 'userSpaceOnUse', y1: 0, y2: 0 }, defs);
  // Heat radiates down from the road into the ground, fading out.
  const down = node('linearGradient', { id: 'down', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  node('stop', { offset: 0, 'stop-color': '#fff', 'stop-opacity': 0.85 }, down);
  node('stop', { offset: 1, 'stop-color': '#fff', 'stop-opacity': 0 }, down);
  const mask = node('mask', { id: 'fade-down', maskContentUnits: 'objectBoundingBox' }, defs);
  node('rect', { width: 1, height: 1, fill: 'url(#down)' }, mask);
  const scaleGrad = node('linearGradient', { id: 'heat-scale', x1: 0, y1: 1, x2: 0, y2: 0 }, defs);
  for (const [o, c] of HEAT) node('stop', { offset: o, 'stop-color': c }, scaleGrad);

  const grid = node('g', {}, svg);
  // Graph paper: a fine 20 m × 200 m grid under the 100 m × 1 km lines.
  for (let h = hMin + 20; h < hMax; h += 20) if (h % 100) node('line', { class: 'grid-minor', x1: M.l, x2: W - M.r, y1: y(h), y2: y(h) }, grid);
  for (let m = 200; m < L; m += 200) if (m % 1000) node('line', { class: 'grid-minor', x1: x(m), x2: x(m), y1: M.t, y2: H - M.b }, grid);
  for (let h = hMin; h <= hMax; h += 100) {
    node('line', { class: 'grid-line', x1: M.l, x2: W - M.r, y1: y(h), y2: y(h) }, grid);
    node('text', { class: 'axis-text', x: M.l - 10, y: y(h) + 4, 'text-anchor': 'end' }, grid, `${h} m`);
  }
  for (let k = 0; k * 1000 <= L; k++) {
    node('line', { class: 'grid-line km', x1: x(k * 1000), x2: x(k * 1000), y1: M.t, y2: H - M.b }, grid);
    node('text', { class: 'axis-text', x: x(k * 1000), y: H - M.b + 18, 'text-anchor': 'middle' }, grid, k === 0 ? 'km 0' : String(k));
  }
  for (const z of corridor.zones.filter((zz) => zz.kind === 'bottom')) {
    node('rect', { class: 'zone-bottom', x: x(z.from_m), y: M.t, width: x(z.to_m) - x(z.from_m), height: H - M.t - M.b }, svg);
    node('text', { class: 'zone-text', x: (x(z.from_m) + x(z.to_m)) / 2, y: H - M.b - 30, 'text-anchor': 'middle' }, svg, 'Bottom');
  }
  // The ground, sliced every 500 m and shaded by its grade: the steep pitches read at a glance.
  for (let a = 0; a < L; a += 500) {
    const b = Math.min(L, a + 500);
    const f = GRADE_FILL[gradeStep(gradeAt(a, b))];
    node('path', { class: 'slope', d: underRoad(a, b), fill: f, stroke: f }, svg);
  }
  node('path', { class: 'road', d: roadPath(0, L) }, svg);
  for (const t of corridor.tunnels ?? []) {
    // Drawn as a hidden line, the way a drawing shows what runs inside the hill.
    node('path', { class: 'tunnel', d: roadPath(t.from_m, t.to_m) }, svg);
    node('path', { class: 'tunnel-hidden', d: roadPath(t.from_m, t.to_m) }, svg);
    const tx = x((t.from_m + t.to_m) / 2);
    const ty = y(heightAt(t.from_m));
    node('line', { class: 'leader', x1: tx, x2: tx, y1: ty - 30, y2: ty - 7 }, svg);
    node('text', { class: 'zone-text', x: tx, y: ty - 36, 'text-anchor': 'middle' }, svg, 'Adoshi tunnel');
  }
  node('text', { class: 'end-text', x: x(0) + 6, y: y(heightAt(0)) - 10 }, svg, `${Math.round(heightAt(0))} m`);
  node('text', { class: 'end-text', x: x(L) - 6, y: y(heightAt(L)) - 10, 'text-anchor': 'end' }, svg, `${Math.round(heightAt(L))} m`);

  // Grade strip under the km axis: the average grade of each km, as on a race stage profile.
  const sy = H - M.b + 28;
  node('text', { class: 'axis-text', x: M.l - 10, y: sy + 14, 'text-anchor': 'end' }, svg, 'grade');
  for (let a = 0; a < L; a += 1000) {
    const b = Math.min(L, a + 1000);
    const g = gradeAt(a, b);
    node('rect', { class: 'grade-cell', x: x(a) + 1, y: sy, width: Math.max(0, x(b) - x(a) - 2), height: 20, fill: GRADE_FILL[gradeStep(g)] }, svg);
    if (x(b) - x(a) > 36) node('text', { class: 'grade-text', x: (x(a) + x(b)) / 2, y: sy + 14, 'text-anchor': 'middle' }, svg, `${g.toFixed(1)}%`);
  }
  const exaggeration = ((H - M.t - M.b) / (hMax - hMin)) / ((W - M.l - M.r) / L);
  $('profile-note').textContent = `Heights drawn ×${Math.round(exaggeration)}: the road drops ${Math.round(corridor.drop_m)} m in ${km(L)} km.`;

  // The camera's temperature scale down the right edge: fade limit marked, each truck pinned to it.
  const bx = W - M.r + 40;
  svg.ty = (f) => M.t + (1 - heatT(f)) * (H - M.t - M.b);
  const bar = node('rect', { class: 'scale-bar', x: bx, y: M.t, width: 12, height: H - M.t - M.b, fill: 'url(#heat-scale)' }, svg);
  node('title', {}, bar, 'Brake temperature now (cautious calibration) on the heat scale, 100–800 °F');
  node('text', { class: 'scale-title', x: bx + 6, y: M.t - 12, 'text-anchor': 'middle' }, svg, 'brakes °F');
  for (const f of [100, 300, 500, 700, 800]) {
    const fade = f === 500;
    node('line', { class: fade ? 'scale-fade' : 'scale-tick', x1: fade ? bx - 4 : bx + 12, x2: bx + 17, y1: svg.ty(f), y2: svg.ty(f) }, svg);
    node('text', { class: fade ? 'scale-text fade-txt' : 'scale-text', x: bx + 20, y: svg.ty(f) + 4 }, svg, fade ? '500 fade' : String(f));
  }
  svg.scaleMarks = node('g', {}, svg);

  svg.hazard = node('g', {}, svg);
  svg.bands = node('g', {}, svg);
  svg.ghost = node('g', { class: 'fade ghost', opacity: 0 }, svg);
  node('title', {}, svg.ghost, 'If the truck is coasting in neutral (no engine braking)');
  node('line', { y1: M.t, y2: H - M.b }, svg.ghost);
  svg.ghostText = node('text', { y: H - M.b - 8, x: 6 }, svg.ghost, '');
  svg.fade = node('g', { class: 'fade', opacity: 0 }, svg);
  node('line', { y1: 28, y2: H - M.b }, svg.fade);
  svg.fadeTag = node('rect', { class: 'fade-tag', y: 4, height: 24, rx: 2, x: 0, width: 0 }, svg.fade);
  svg.fadeText = node('text', { class: 'fade-tag-text', y: 21, x: 0 }, svg.fade, '');
  svg.trucks = node('g', {}, svg);
}

// ---- live drawing --------------------------------------------------------
function onRoad() {
  return [...trucks.values()].filter((s) => Number.isFinite(s.chainage_m) && lastEventTs - s.event_ts < STALE_MS);
}
function ranked() {
  return onRoad().sort((a, b) => STATE_INFO[stateOf(a)].rank - STATE_INFO[stateOf(b)].rank || b.chainage_m - a.chainage_m);
}

function drawTrucks() {
  const L = corridor.length_m;
  const live = new Set();
  // Chips go in the first lane where they don't touch the chip before them.
  const lanes = ROW_Y.map(() => -Infinity);
  const laneOf = new Map();
  for (const s of onRoad().sort((a, b) => a.chainage_m - b.chainage_m)) {
    const cx = x(Math.min(s.chainage_m, L));
    let r = lanes.findIndex((right) => cx - right >= CHIP_W + 6);
    if (r < 0) r = lanes.indexOf(Math.min(...lanes));
    lanes[r] = cx;
    laneOf.set(s.device_id, r);
  }
  for (const s of onRoad()) {
    live.add(s.device_id);
    let d = drawn.get(s.device_id);
    if (!d) {
      const band = node('path', { class: 'band-line' }, svg.bands);
      const g = node('g', { class: 'truck', tabindex: 0, role: 'button' }, svg.trucks);
      g.stem = node('line', { class: 'stem', x1: 0, x2: 0 }, g);
      g.glow = node('circle', { class: 'glow', r: 0, filter: 'url(#glow)' }, g);
      node('circle', { class: 'halo', r: 10 }, g);
      // The camera's spot-meter reticle marks the selected truck.
      node('path', { class: 'ring', d: 'M-14,0a14,14 0 1,0 28,0a14,14 0 1,0 -28,0M-22,0H-16M16,0H22M0,-22V-16M0,16V22' }, g);
      g.spot = node('text', { class: 'spot', x: 20, y: 32 }, g, '');
      g.shape = node('path', {}, g);
      g.chipBg = node('rect', { class: 'chip-bg', width: CHIP_W, height: CHIP_H, rx: 2 }, g);
      g.chipMark = node('path', { class: 'chip-mark' }, g);
      g.chip = node('text', { class: 'chip' }, g, '');
      g.title = node('title', {}, g, '');
      const pick = () => { userPicked = true; select(s.device_id); };
      g.addEventListener('click', pick);
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      d = { g, band };
      drawn.set(s.device_id, d);
    }
    const st = stateOf(s);
    const c = Math.min(s.chainage_m, L);
    const cx = x(c);
    const cy = y(heightAt(c));
    const sel = s.device_id === selected;
    d.g.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px)`;
    d.g.classList.toggle('selected', sel);
    d.g.dataset.st = st;
    d.g.setAttribute('aria-label', `${name(s)}, ${STATE_INFO[st].word}`);
    d.g.title.textContent = `${name(s)}, ${STATE_INFO[st].word}`;
    // Chip in its lane above the plot, with a leader line down to the truck.
    const top = ROW_Y[laneOf.get(s.device_id)] - cy;
    const left = Math.min(-CHIP_W / 2, W - 2 - cx - CHIP_W);
    d.g.chipBg.setAttribute('x', left);
    d.g.chipBg.setAttribute('y', top);
    d.g.chipMark.setAttribute('d', SHAPES[st]);
    d.g.chipMark.setAttribute('transform', `translate(${left + 12},${top + CHIP_H / 2}) scale(0.62)`);
    d.g.chip.setAttribute('x', left + 23);
    d.g.chip.setAttribute('y', top + 15.5);
    d.g.chip.textContent = `${s.label ?? '?'} ${tonnes(s).replace(' ', '')}`;
    d.g.stem.setAttribute('x1', Math.max(left + 6, Math.min(0, left + CHIP_W - 6)));
    d.g.stem.setAttribute('y1', top + CHIP_H);
    d.g.stem.setAttribute('y2', -12);
    // A shape per state, so colour is never the only signal; after ignition off the shape goes hollow.
    d.g.shape.setAttribute('d', SHAPES[st]);
    d.g.shape.setAttribute('class', `mark ${st}`);
    // Its brakes glow at their temperature now; the reticle reads it out.
    const hot = Number.isFinite(s.t_now_hi_f) ? s.t_now_hi_f : null;
    d.g.glow.setAttribute('fill', hot == null ? 'none' : heatColor(hot));
    d.g.glow.setAttribute('r', hot == null ? 0 : (11 + 13 * heatT(hot)).toFixed(1));
    d.g.spot.textContent = sel && hot != null ? `${hot} °F` : '';
    // Heat trail behind the truck: full strength for the selected one, a thread for the others.
    d.band.setAttribute('d', roadPath(Math.max(0, c - BAND_M), Math.max(c, 1)));
    d.band.setAttribute('stroke', hot == null ? COLOR[st] : heatColor(hot));
    d.band.classList.toggle('selected', sel);
  }
  for (const [id, d] of drawn) {
    if (!live.has(id)) { d.g.remove(); d.band.remove(); drawn.delete(id); }
  }
  // Pin each truck to the temperature scale, hottest at the top; near-equal ones step left.
  svg.scaleMarks.replaceChildren();
  let prevY = -Infinity;
  let dx = 0;
  for (const s of onRoad().filter((t) => Number.isFinite(t.t_now_hi_f)).sort((a, b) => b.t_now_hi_f - a.t_now_hi_f)) {
    const yy = svg.ty(s.t_now_hi_f);
    dx = yy - prevY < 13 ? dx + 16 : 0;
    prevY = yy;
    const g = node('g', { class: `scale-mark${s.device_id === selected ? ' selected' : ''}`, transform: `translate(${W - M.r + 37 - dx},${yy.toFixed(1)})` }, svg.scaleMarks);
    node('path', { d: 'M0,0L-6,-4.5V4.5Z' }, g);
    node('text', { x: -9, y: 4, 'text-anchor': 'end' }, g, s.label ?? '?');
  }
  // For the selected truck, where its brakes end up at the bottom: a hollow pin and a span on the scale.
  const sel = trucks.get(selected);
  if (sel && Number.isFinite(sel.t_bottom_hi_f) && Number.isFinite(sel.t_now_hi_f) && onRoad().includes(sel)) {
    const bx = W - M.r + 40;
    node('line', { class: 'scale-span', x1: bx + 6, x2: bx + 6, y1: svg.ty(sel.t_now_hi_f), y2: svg.ty(sel.t_bottom_hi_f) }, svg.scaleMarks);
    const g = node('g', { class: 'scale-mark bottom', transform: `translate(${bx - 3},${svg.ty(sel.t_bottom_hi_f).toFixed(1)})` }, svg.scaleMarks);
    node('path', { d: 'M0,0L-6,-4.5V4.5Z' }, g);
    node('text', { x: -9, y: 4, 'text-anchor': 'end' }, g, 'bottom');
  }
  $('empty').hidden = live.size > 0;
}

// Like terrain ahead of an aircraft on a profile view, the road ahead of the
// selected truck is painted with its brake heat if it kept its speed, on the
// camera's scale. The colours pass through the twin's own numbers (cautious
// calibration): now at the truck, 500 °F at its fade point, and its temperature
// at the bottom; between them the heat is drawn linearly.
function heatAt(knots, m) {
  for (let i = 1; i < knots.length; i++) {
    const [a, ta] = knots[i - 1];
    const [b, tb] = knots[i];
    if (m <= b) return ta + ((tb - ta) * (m - a)) / Math.max(1, b - a);
  }
  return knots.at(-1)[1];
}
function drawHazard(s) {
  svg.hazard.replaceChildren();
  if (!s || !Number.isFinite(s.t_now_hi_f) || !Number.isFinite(s.t_bottom_hi_f)) return;
  const descentEnd = corridor.zones.find((z) => z.kind === 'descent')?.to_m ?? corridor.length_m;
  const c = Math.min(s.chainage_m, corridor.length_m);
  if (c >= descentEnd - 50) return;
  const knots = [[c, s.t_now_hi_f]];
  if (Number.isFinite(s.fade_at_hi_m) && s.fade_at_hi_m > c && s.fade_at_hi_m < descentEnd) knots.push([s.fade_at_hi_m, s.fade_limit_f ?? 500]);
  knots.push([descentEnd, s.t_bottom_hi_f]);
  svg.heatGrad.setAttribute('x1', x(c).toFixed(1));
  svg.heatGrad.setAttribute('x2', x(descentEnd).toFixed(1));
  const N = 32;
  svg.heatGrad.replaceChildren();
  for (let i = 0; i <= N; i++) node('stop', { offset: (i / N).toFixed(3), 'stop-color': heatColor(heatAt(knots, c + ((descentEnd - c) * i) / N)) }, svg.heatGrad);
  const tip = `Brake heat ahead at this speed (cautious model): ${s.t_now_hi_f} °F now${knots.length > 2 ? `, 500 °F at km ${km(s.fade_at_hi_m)}` : ''}, ${s.t_bottom_hi_f} °F at the bottom`;
  const wash = node('path', { class: 'heat-wash', d: underRoad(c, descentEnd), fill: 'url(#heat-ahead)', mask: 'url(#fade-down)' }, svg.hazard);
  node('title', {}, wash, tip);
  const road = node('path', { class: 'heat-road', d: roadPath(c, descentEnd), stroke: 'url(#heat-ahead)' }, svg.hazard);
  node('title', {}, road, tip);
}

function drawFadeLines(s) {
  const show = (g, at) => {
    if (s && Number.isFinite(at) && at <= corridor.length_m) {
      g.style.transform = `translateX(${x(at).toFixed(1)}px)`;
      g.setAttribute('opacity', 1);
      return true;
    }
    g.setAttribute('opacity', 0);
    return false;
  };
  drawHazard(s);
  if (show(svg.fade, s?.fade_at_hi_m)) {
    const both = s.peak_lo_f > s.fade_limit_f;
    const eta = !Number.isFinite(s.eta_fade_s) ? '' : s.eta_fade_s <= 0 ? ', now' : ` in ${dur(s.eta_fade_s)}`;
    svg.fadeText.textContent = `${both ? 'Brakes fade' : 'Cautious model: fade'} at km ${km(s.fade_at_hi_m)}${eta}`;
    // The tag stays inside the frame near either end.
    const w = svg.fadeText.getComputedTextLength() + 20;
    const fx = x(s.fade_at_hi_m);
    const left = Math.max(4 - fx, Math.min(-w / 2, W - 4 - fx - w));
    svg.fadeTag.setAttribute('x', left);
    svg.fadeTag.setAttribute('width', w);
    svg.fadeText.setAttribute('x', left + 10);
    svg.fade.classList.toggle('cautious', !both);
  }
  if (show(svg.ghost, s?.coast_fade_at_hi_m) && s.coast_fade_at_hi_m !== s.fade_at_hi_m) {
    svg.ghostText.textContent = 'if coasting';
  } else svg.ghostText.textContent = '';
}

const rowEls = new Map(); // device_id → <tr>, reused so a click is never lost to a re-render
function drawList() {
  if (!$('truck-rows')) return; // the camera view has no list: trucks are picked on the image
  const rows = ranked();
  $('count').textContent = rows.length;
  const body = $('truck-rows');
  const keep = new Set(rows.map((s) => s.device_id));
  for (const [id, tr] of rowEls) if (!keep.has(id)) { tr.remove(); rowEls.delete(id); }
  rows.forEach((s, i) => {
    let tr = rowEls.get(s.device_id);
    if (!tr) {
      tr = html('tr');
      tr.tabIndex = 0;
      for (let k = 0; k < 5; k++) html('td', k >= 2 ? 'num' : null, '', tr);
      const pick = () => { userPicked = true; select(s.device_id); };
      tr.addEventListener('click', pick);
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') pick(); });
      rowEls.set(s.device_id, tr);
    }
    const st = STATE_INFO[stateOf(s)];
    const [c0, c1, c2, c3, c4] = tr.children;
    c0.className = `state ${st.cls}`;
    c0.replaceChildren(ico(stateOf(s)), document.createTextNode(st.word));
    c1.textContent = `${s.label ?? '?'} (sim)`;
    c2.textContent = s.mass_kg ? Math.round(s.mass_kg / 1000) : '–';
    c3.textContent = Math.round(s.speed_kmh);
    c4.textContent = Number.isFinite(s.safe_kmh) ? `→${s.safe_kmh}` : '–';
    tr.classList.toggle('selected', s.device_id === selected);
    if (body.children[i] !== tr) body.insertBefore(tr, body.children[i] ?? null);
  });
}

function setBar(el, lo, hi, st) {
  if (!el) return;
  const scale = (f) => heatT(f) * 100; // the camera's 100–800 °F scale
  const band = el.querySelector('.band');
  band.className = `band ${st === 'off' ? 'red' : st}`;
  band.style.left = `${scale(lo)}%`;
  band.style.width = `${Math.max(1, scale(hi) - scale(lo))}%`;
  band.style.background = `linear-gradient(90deg, ${heatColor(lo)}, ${heatColor(hi)})`;
  el.querySelector('.fade-mark').style.left = `${scale(500)}%`;
}

function drawStrip() {
  const s = trucks.get(selected);
  if (!s || !Number.isFinite(s.t_now_hi_f)) {
    $('sel-name').textContent = s ? name(s) : 'No truck yet';
    $('sel-desc').textContent = s ? 'Waiting for the brake model.' : 'Click a truck to read its brakes.';
    return;
  }
  const st = stateOf(s);
  const engine = s.ignition ? 'engine braking assumed in gear' : 'ignition off: no engine braking';
  $('sel-name').textContent = name(s);
  $('sel-desc').textContent = `${tonnes(s)}${s.truck_desc ? ` ${s.truck_desc.replace(/^\d+ t /, '')}` : ''}, ${engine}.`;
  $('now-text').textContent = `${s.t_now_lo_f}–${s.t_now_hi_f} °F`;
  $('bottom-text').textContent = `${s.t_bottom_lo_f}–${s.t_bottom_hi_f} °F`;
  const nowSt = s.t_now_lo_f > 500 ? 'red' : s.t_now_hi_f > 500 ? 'amber' : 'green';
  setBar($('thermo-now'), s.t_now_lo_f, s.t_now_hi_f, nowSt);
  setBar($('thermo-bottom'), s.t_bottom_lo_f, s.t_bottom_hi_f, st === 'off' ? 'amber' : st);
  $('adv-num').textContent = s.safe_kmh > 0 ? s.safe_kmh : 'STOP';
  document.querySelector('#advisory .unit').hidden = !(s.safe_kmh > 0);
  const mins = Math.round(s.eta_bottom_s / 60);
  $('f-bottom').textContent = s.zone_kind === 'bottom' ? 'at the bottom' : `${km(corridor.length_m - s.chainage_m)} km, ${mins < 1 ? '<1' : mins} min`;
  // From when the tracker sent the packet (our simulator stamps sent_ts; a real
  // tracker's event time is close to it) to when the twin decided.
  const lat = (s.decided_ts - (s.sent_ts ?? s.event_ts)) / 1000;
  $('f-latency').textContent = lat >= 0 && lat < 60 ? `${lat.toFixed(1)} s` : s.late ? 'late packet' : '–';
  $('f-coast').textContent = Number.isFinite(s.coast_peak_hi_f) ? `peak ${s.coast_peak_hi_f} °F` : '–';
}

// ---- alert cards ---------------------------------------------------------
function card(a) {
  const s = trucks.get(a.device_id) ?? a;
  const div = html('article', 'card');
  const p = (text, cls) => html('p', cls, text, div);
  const head = (st, text, right = null) => {
    const h = html('h3', null, null, div);
    ico(st, h);
    html('span', 'h-text', text, h);
    if (right) html('span', 'h-count num', right, h);
  };
  if (a.rule === 'ENGINE_OFF') {
    div.classList.add('critical');
    head('off', `Engine off while rolling: ${name(a)}`);
    p(`Ignition off at km ${km(a.chainage_m)}, ${Math.round(a.speed_kmh)} km/h, inside the ghat.`);
    p('No engine braking; the air tanks stop refilling.');
    p('Call now: "Engine chalu karo, gear mein daalo."', 'script');
    p('(Start the engine, put it in gear.)', 'gloss');
  } else if (a.rule === 'FADE_RISK') {
    div.classList.add('red');
    const n = s.descent_id === a.descent_id ? s : a; // live numbers while the same descent goes on
    head('red', `${name(a)}, ${tonnes(s)}, is red`, Number.isFinite(n.eta_fade_s) ? (n.eta_fade_s > 0 ? mmss(n.eta_fade_s) : 'NOW') : null);
    const eta = Number.isFinite(n.eta_fade_s) ? `, in about ${about(n.eta_fade_s)}` : '';
    p(n.fade_at_hi_m == null || n.eta_fade_s <= 0 ? 'Brakes at the fade limit now.' : `Brakes reach fade at km ${km(n.fade_at_hi_m)} at ${Math.round(n.speed_kmh)} km/h${eta}.`);
    p(n.safe_kmh > 0 ? `Safe speed now: ${n.safe_kmh} km/h, low gear.` : 'Stop at the next safe place and let the brakes cool.');
    p(n.safe_kmh > 0 ? `Call script: "Speed ${n.safe_kmh} pe lao, gear neeche karo."` : 'Call script: "Gaadi side mein roko, brake thande hone do."', 'script');
    p(n.safe_kmh > 0 ? `(Slow to ${n.safe_kmh}, shift down.)` : '(Pull over, let the brakes cool.)', 'gloss');
  } else {
    div.classList.add('amber');
    head('amber', `${name(a)} is over the safe speed`);
    p(`${Math.round(a.speed_kmh)} km/h, faster than even the optimistic model allows, for 20 s. Advisory ${a.safe_kmh} km/h.`);
  }
  const meta = html('div', 'meta', null, div);
  const lat = (a.decided_ts - (a.sent_ts ?? a.event_ts)) / 1000;
  const how = a.rule === 'ENGINE_OFF' ? 'On the ignition-off packet' : `Raised at km ${km(a.chainage_m)}`;
  const post = [...police.values()].some((p) => p.descent_id === a.descent_id && p.state === 'FIRING' && p.reasons?.includes(a.rule));
  html('span', null, `${a.late ? 'Late, from history. ' : ''}${how}${lat >= 0 && lat < 60 ? `, ${lat.toFixed(1)} s after the packet` : ''}.${post ? ' Traffic post alerted.' : ''}`, meta);
  const btn = html('button', null, acked.has(a.episode_id) ? 'Acknowledged' : 'Acknowledge', meta);
  btn.type = 'button';
  btn.addEventListener('click', () => { acked.add(a.episode_id); drawCards(); });
  if (acked.has(a.episode_id)) div.classList.add('acked');
  div.addEventListener('click', (e) => { if (e.target !== btn) { userPicked = true; select(a.device_id); } });
  return div;
}

const cardEls = new Map();
function drawCards() {
  const order = { ENGINE_OFF: 0, FADE_RISK: 1, OVERSPEED: 2 };
  const current = (a) => !trucks.get(a.device_id)?.descent_id || trucks.get(a.device_id).descent_id === a.descent_id;
  const firing = [...alerts.values()].filter((a) => a.state === 'FIRING' && current(a))
    .sort((a, b) => order[a.rule] - order[b.rule] || b.event_ts - a.event_ts);
  const want = new Set(firing.map((a) => a.episode_id));
  for (const [id, el] of cardEls) if (!want.has(id)) { el.remove(); cardEls.delete(id); }
  const box = $('cards');
  firing.forEach((a, i) => {
    let el = cardEls.get(a.episode_id);
    const fresh = card(a);
    if (el) { el.replaceChildren(...fresh.childNodes); el.className = fresh.className; el.style.animation = 'none'; } else { el = fresh; cardEls.set(a.episode_id, el); }
    if (box.children[i] !== el) box.insertBefore(el, box.children[i] ?? null);
  });
  $('no-alerts').hidden = firing.length > 0;
}

// ---- selection and refresh -----------------------------------------------
function select(id) {
  selected = id;
  render();
}
function render() {
  if (!userPicked || !trucks.has(selected)) selected = ranked()[0]?.device_id ?? null;
  drawTrucks();
  drawList();
  drawFadeLines(trucks.get(selected));
  drawStrip();
  drawCards();
  if (lastEventTs) $('clock').textContent = new Date(lastEventTs).toLocaleTimeString('en-GB');
}

// ---- stage restarts (the kill test) ------------------------------------------
// A restarted twin replays its input topic; the backend drops the states it has
// already seen, so the first new state with a new twin_run is the first fix
// after the outage. Show where each truck picked up, so it is plain the heat
// carried over instead of starting cold.
function noteRestart(v, old) {
  if (!v.twin_run || v.late) return;
  if (twinRun === null) { twinRun = v.twin_run; return; }
  if (v.twin_run !== twinRun) {
    twinRun = v.twin_run;
    clearTimeout(restart?.timer);
    restart = { run: v.twin_run, lines: new Map() };
  }
  if (!restart || restart.run !== v.twin_run || restart.lines.has(v.device_id) || restart.lines.size >= 3 || !Number.isFinite(v.t_now_hi_f)) return;
  const same = old?.descent_id === v.descent_id && Number.isFinite(old?.t_now_hi_f) && old.twin_run !== v.twin_run;
  restart.lines.set(v.device_id, same
    ? `${name(v)}: ${old.t_now_lo_f}–${old.t_now_hi_f} °F at km ${km(old.chainage_m)} before, ${v.t_now_lo_f}–${v.t_now_hi_f} °F at km ${km(v.chainage_m)} after`
    : `${name(v)}: ${v.t_now_lo_f}–${v.t_now_hi_f} °F at km ${km(v.chainage_m)}`);
  const at = new Date(v.twin_run);
  $('notice-title').textContent = `Brake twin restarted${Number.isNaN(at.getTime()) ? '' : ` at ${at.toLocaleTimeString('en-GB')}`}. It rebuilt itself by replaying its topic, so the heat carried over instead of starting cold.`;
  $('notice-lines').replaceChildren(...[...restart.lines.values()].map((t) => html('li', null, t)));
  $('notice').hidden = false;
  clearTimeout(restart.timer);
  restart.timer = setTimeout(() => { $('notice').hidden = true; }, 60_000);
}

function keep(rec, live = false) {
  const v = rec.value;
  if (rec.kind === 'state' && live) noteRestart(v, trucks.get(v.device_id));
  if (rec.kind === 'state' || (rec.kind === 'event' && !trucks.get(v.device_id)?.twin_ver)) {
    const old = trucks.get(v.device_id);
    if (!old || v.event_ts >= old.event_ts || (old.descent_id && v.descent_id !== old.descent_id)) trucks.set(v.device_id, v);
  } else if (rec.kind === 'alert') {
    alerts.set(v.episode_id, v);
  } else if (rec.kind === 'police') {
    police.set(v.episode_id, v);
  }
  if (Number.isFinite(v.event_ts)) lastEventTs = Math.max(lastEventTs, v.event_ts);
}

let pending = false;
function schedule() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; render(); });
}

function tickStatus() {
  const pipe = $('pipe');
  const fresh = Date.now() - lastRecordAt < 30_000;
  pipe.className = `pipe ${!connected ? 'down' : fresh ? 'ok' : 'wait'}`;
  $('pipe-text').textContent = !connected ? 'reconnecting' : fresh ? 'pipeline OK' : 'connected, no data in 30 s';
}

function connect() {
  const es = new EventSource('/stream');
  es.addEventListener('open', () => { connected = true; tickStatus(); });
  es.addEventListener('error', () => { connected = false; tickStatus(); });
  es.addEventListener('snapshot', (m) => {
    const snap = JSON.parse(m.data);
    for (const t of Object.values(snap.trucks)) {
      if (t.event) keep({ kind: 'event', value: t.event });
      if (t.state) keep({ kind: 'state', value: t.state });
    }
    for (const a of snap.alerts) keep({ kind: 'alert', value: a });
    for (const p of snap.police ?? []) keep({ kind: 'police', value: p });
    const newest = Object.values(snap.trucks).map((t) => t.state).filter(Boolean).sort((a, b) => b.event_ts - a.event_ts)[0];
    if (newest?.twin_run) twinRun = newest.twin_run;
    schedule();
  });
  es.addEventListener('record', (m) => {
    keep(JSON.parse(m.data), true);
    lastRecordAt = Date.now();
    schedule();
  });
}

// ---- recorded run (public/replay.js) -------------------------------------------
function resetView() {
  trucks.clear();
  alerts.clear();
  police.clear();
  acked.clear();
  lastEventTs = 0;
  selected = null;
  userPicked = false;
  twinRun = null;
  clearTimeout(restart?.timer);
  restart = null;
  $('notice').hidden = true;
  schedule();
}

(async function init() {
  corridor = await (await fetch('/corridor.json')).json();
  drawProfile();
  render();
  if (FadeReplay.on) {
    FadeReplay.start({ onReset: resetView, onRecord: (r) => { keep(r, true); schedule(); }, idleText: 'No trucks on the descent right now.' });
    return;
  }
  connect();
  setInterval(tickStatus, 1000);
  FadeReplay.offer();
})();
