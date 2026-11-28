// Fade Line desk view. Live from /stream (Server-Sent Events), or at /?replay a
// recorded run of the pipeline played back with its own timing. All text goes
// in through textContent and SVG through createElementNS: no HTML from data.
//
// The screen is drawn as a road engineer's longitudinal section (L-section):
// the profile on top and a ruled table under it (chainage, level, grade and the
// selected truck's brake forecast), trucks as balloons on leaders, and the
// checker's red pen only for what someone must act on now.
const SVG_NS = 'http://www.w3.org/2000/svg';
const W = 1200;
const H = 700;
const M = { l: 118, r: 24, t: 100, b: 118 }; // the bottom margin holds the table
const PB = H - M.b; // bottom of the profile
const RH = 21; // table row height
const TY = PB + 8; // top of the table
const rowY = (i) => TY + i * RH;
const ROWS = ['Chainage, km', 'Level, m', 'Grade, %', null, 'To fade']; // row 3 is labelled per truck
const ROW_Y = [32, 58, 84]; // balloon lanes above the profile
const CHIP_W = 112; // a balloon and its label, for packing the lanes
// The ground is section-hatched, closer where steeper: <3 %, 3–5 %, 5–7 %, >7 %.
const HATCH = [10, 7.5, 5.5, 4];
const gradeStep = (g) => (g < 3 ? 0 : g < 5 ? 1 : g < 7 ? 2 : 3);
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

let corridor = null;
const trucks = new Map(); // device_id → latest brake state (or packet, before the twin has one)
const alerts = new Map(); // episode_id → latest alert record
const police = new Map(); // episode_id → latest traffic-post alert
const acked = new Set();
let twinRun = null; // the twin process's run id, from its states
let restart = null; // { run, lines: Map(device_id → text), timer }
const drawn = new Map(); // device_id → the truck's <g>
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
const y = (h) => M.t + ((hMax - h) / (hMax - hMin)) * (PB - M.t);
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
const underRoad = (a, b) => `${roadPath(a, b)} L${x(b).toFixed(1)},${PB} L${x(a).toFixed(1)},${PB} Z`;

function drawProfile() {
  const L = corridor.length_m;
  hMin = Math.floor((Math.min(...corridor.points.map((p) => p.h)) - 40) / 100) * 100;
  hMax = Math.ceil((Math.max(...corridor.points.map((p) => p.h)) + 20) / 100) * 100;
  const defs = node('defs', {}, svg);
  HATCH.forEach((gap, i) => {
    const pat = node('pattern', { id: `hatch-${i}`, patternUnits: 'userSpaceOnUse', width: gap, height: gap, patternTransform: 'rotate(45)' }, defs);
    node('line', { class: 'hatch', x1: 0, y1: 0, x2: 0, y2: gap }, pat);
  });

  const grid = node('g', {}, svg);
  // Section paper: a fine 20 m × 200 m grid under the 100 m × 1 km lines.
  for (let h = hMin + 20; h < hMax; h += 20) if (h % 100) node('line', { class: 'grid-minor', x1: M.l, x2: W - M.r, y1: y(h), y2: y(h) }, grid);
  for (let m = 200; m < L; m += 200) if (m % 1000) node('line', { class: 'grid-minor', x1: x(m), x2: x(m), y1: M.t, y2: PB }, grid);
  for (let h = hMin; h <= hMax; h += 100) {
    node('line', { class: 'grid-line', x1: M.l, x2: W - M.r, y1: y(h), y2: y(h) }, grid);
    node('text', { class: 'axis-text', x: M.l - 10, y: y(h) + 5, 'text-anchor': 'end' }, grid, `${h} m`);
  }
  for (let k = 0; k * 1000 <= L; k++) node('line', { class: 'grid-line', x1: x(k * 1000), x2: x(k * 1000), y1: M.t, y2: PB }, grid);
  for (const z of corridor.zones.filter((zz) => zz.kind === 'bottom')) {
    node('rect', { class: 'zone-bottom', x: x(z.from_m), y: M.t, width: x(z.to_m) - x(z.from_m), height: PB - M.t }, svg);
    node('text', { class: 'zone-text', x: (x(z.from_m) + x(z.to_m)) / 2, y: M.t + 18, 'text-anchor': 'middle' }, svg, 'Bottom');
  }
  // The ground in section: hatched, the hatch closer where the road is steeper.
  node('path', { class: 'ground', d: underRoad(0, L) }, svg);
  for (let a = 0; a < L; a += 500) {
    const b = Math.min(L, a + 500);
    node('path', { d: underRoad(a, b), fill: `url(#hatch-${gradeStep(gradeAt(a, b))})` }, svg);
  }
  svg.hazard = node('g', {}, svg); // the markup on the road ahead, under the road line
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
  node('text', { class: 'end-text', x: x(0) + 6, y: y(heightAt(0)) - 12 }, svg, `${Math.round(heightAt(0))} m`);
  node('text', { class: 'end-text', x: x(L) - 6, y: y(heightAt(L)) - 12, 'text-anchor': 'end' }, svg, `${Math.round(heightAt(L))} m`);

  // The table under the profile, on the same chainage as the drawing.
  const t = node('g', {}, svg);
  for (let i = 0; i <= ROWS.length; i++) node('line', { class: i === 0 || i === ROWS.length ? 't-rule edge' : 't-rule', x1: 6, x2: W - M.r, y1: rowY(i), y2: rowY(i) }, t);
  ROWS.forEach((label, i) => { if (label) node('text', { class: 't-label', x: 10, y: rowY(i) + 15 }, t, label); });
  node('line', { class: 't-rule', x1: M.l - 14, x2: M.l - 14, y1: TY, y2: rowY(ROWS.length) }, t);
  for (let k = 0; k * 1000 <= L; k++) {
    const sx = x(k * 1000);
    const at = k === 0 ? { x: sx + 4, 'text-anchor': 'start' } : { x: sx, 'text-anchor': 'middle' };
    node('line', { class: 't-tick', x1: sx, x2: sx, y1: TY, y2: rowY(4) }, t);
    node('text', { class: 't-val', ...at, y: rowY(0) + 15 }, t, String(k));
    node('text', { class: 't-val', ...at, y: rowY(1) + 15 }, t, String(Math.round(heightAt(k * 1000))));
  }
  for (let a = 0; a < L; a += 1000) {
    const b = Math.min(L, a + 1000);
    const g = gradeAt(a, b);
    if (x(b) - x(a) > 30) node('text', { class: g >= 5 ? 't-val steep' : 't-val', x: (x(a) + x(b)) / 2, y: rowY(2) + 15, 'text-anchor': 'middle' }, t, g.toFixed(1));
  }
  svg.brakeRow = node('g', {}, svg);
  svg.dimRow = node('g', {}, svg);
  const exaggeration = ((PB - M.t) / (hMax - hMin)) / ((W - M.l - M.r) / L);
  $('profile-note').textContent = `Heights drawn ×${Math.round(exaggeration)}: the road drops ${Math.round(corridor.drop_m)} m in ${km(L)} km.`;

  svg.ghost = node('g', { class: 'fade ghost', opacity: 0 }, svg);
  node('title', {}, svg.ghost, 'If the truck is coasting in neutral (no engine braking)');
  node('line', { y1: M.t, y2: PB }, svg.ghost);
  svg.ghostText = node('text', { y: PB - 8, x: 6 }, svg.ghost, '');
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
  // Balloons go in the first lane where they don't touch the one before them.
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
    let g = drawn.get(s.device_id);
    if (!g) {
      g = node('g', { class: 'truck', tabindex: 0, role: 'button' }, svg.trucks);
      g.stem = node('line', { class: 'stem' }, g);
      g.mark = node('path', {}, g);
      g.outer = node('path', { class: 'bal-outer' }, g); // a double outline marks the selected truck
      g.bal = node('path', { class: 'bal' }, g);
      g.letter = node('text', { class: 'bal-letter', 'text-anchor': 'middle' }, g, '');
      g.label = node('text', { class: 'bal-label' }, g);
      g.mass = node('tspan', {}, g.label, '');
      g.temp = node('tspan', {}, g.label, '');
      g.title = node('title', {}, g, '');
      const pick = () => { userPicked = true; select(s.device_id); };
      g.addEventListener('click', pick);
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      drawn.set(s.device_id, g);
    }
    const st = stateOf(s);
    const c = Math.min(s.chainage_m, L);
    const cx = x(c);
    const cy = y(heightAt(c));
    const hot = Number.isFinite(s.t_now_hi_f) ? s.t_now_hi_f : null;
    const say = `${name(s)}, ${tonnes(s)}, ${STATE_INFO[st].word}${hot == null ? '' : `, brakes ${hot} °F`}`;
    g.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px)`;
    g.classList.toggle('selected', s.device_id === selected);
    g.dataset.st = st;
    g.setAttribute('aria-label', say);
    g.title.textContent = say;
    // The balloon: the state's shape around the truck's letter, in its lane, on a leader down to the truck.
    const by = ROW_Y[laneOf.get(s.device_id)] - cy;
    const bx = Math.max(17 - cx, Math.min(0, W - 6 - cx - CHIP_W + 14));
    g.bal.setAttribute('d', SHAPES[st]);
    g.bal.setAttribute('transform', `translate(${bx},${by}) scale(1.75)`);
    g.outer.setAttribute('d', SHAPES[st]);
    g.outer.setAttribute('transform', `translate(${bx},${by}) scale(2.25)`);
    g.letter.setAttribute('x', bx);
    g.letter.setAttribute('y', by + (st === 'amber' ? 7 : 5));
    g.letter.textContent = s.label ?? '?';
    g.label.setAttribute('x', bx + 20);
    g.label.setAttribute('y', by + 5);
    g.mass.textContent = tonnes(s);
    g.temp.textContent = hot == null ? '' : `, ${hot} °F`;
    g.temp.setAttribute('class', hot != null && hot >= 500 ? 'over' : '');
    g.stem.setAttribute('x1', bx);
    g.stem.setAttribute('y1', by + 15);
    g.stem.setAttribute('x2', 0);
    g.stem.setAttribute('y2', -8);
    // The same shape on the road, so colour is never the only signal.
    g.mark.setAttribute('d', SHAPES[st]);
    g.mark.setAttribute('class', `mark ${st}`);
  }
  for (const [id, g] of drawn) if (!live.has(id)) { g.remove(); drawn.delete(id); }
  $('empty').hidden = live.size > 0;
}

// The selected truck's brake forecast at its current speed comes from the twin's
// own numbers (cautious calibration): now at the truck, 500 °F at its fade point
// and its temperature at the bottom. Between those points the table reads a
// straight line, and the tooltip says so.
function heatAt(knots, m) {
  for (let i = 1; i < knots.length; i++) {
    const [a, ta] = knots[i - 1];
    const [b, tb] = knots[i];
    if (m <= b) return ta + ((tb - ta) * (m - a)) / Math.max(1, b - a);
  }
  return knots.at(-1)[1];
}

// A revision cloud: the outline resampled every `step` px, each piece an arc
// bulging outward (the outline runs left to right along the top, back along the bottom).
function cloudPath(pts, step = 13) {
  const ring = [...pts, pts[0]];
  const seg = [];
  for (let i = 1; i < ring.length; i++) seg.push(Math.hypot(ring[i][0] - ring[i - 1][0], ring[i][1] - ring[i - 1][1]));
  const total = seg.reduce((a, b) => a + b, 0);
  const n = Math.max(8, Math.round(total / step));
  const at = (dist) => {
    let i = 0;
    while (i < seg.length - 1 && dist > seg[i]) { dist -= seg[i]; i++; }
    const k = seg[i] ? Math.min(1, dist / seg[i]) : 0;
    return [ring[i][0] + (ring[i + 1][0] - ring[i][0]) * k, ring[i][1] + (ring[i + 1][1] - ring[i][1]) * k];
  };
  const r = ((total / n) * 0.62).toFixed(1);
  let d = '';
  for (let j = 0; j <= n; j++) {
    const [px, py] = at((total * j) / n);
    d += j ? ` A${r},${r} 0 0 1 ${px.toFixed(1)},${py.toFixed(1)}` : `M${px.toFixed(1)},${py.toFixed(1)}`;
  }
  return d;
}
function roadPoints(from, to, dy) {
  const pts = [[x(from), y(heightAt(from)) + dy]];
  for (const p of corridor.points) if (p.c > from && p.c < to) pts.push([x(p.c), y(p.h) + dy]);
  pts.push([x(to), y(heightAt(to)) + dy]);
  return pts;
}

function drawAhead(s) {
  svg.hazard.replaceChildren();
  svg.brakeRow.replaceChildren();
  svg.dimRow.replaceChildren();
  const label = node('text', { class: 't-label', x: 10, y: rowY(3) + 15 }, svg.brakeRow, s ? `Brakes ${s.label ?? '?'}, °F` : 'Brakes, °F');
  if (!s || !Number.isFinite(s.t_now_hi_f) || !Number.isFinite(s.t_bottom_hi_f)) return;
  const L = corridor.length_m;
  const end = corridor.zones.find((z) => z.kind === 'descent')?.to_m ?? L;
  const c = Math.min(s.chainage_m, L);
  const cx = x(c);
  const limit = s.fade_limit_f ?? 500;
  const fade = Number.isFinite(s.fade_at_hi_m) && s.fade_at_hi_m < end ? s.fade_at_hi_m : null;
  const both = s.peak_lo_f > limit; // past the limit under both calibrations: RED
  const knots = [[c, s.t_now_hi_f]];
  if (fade != null && fade > c) knots.push([fade, limit]);
  knots.push([end, s.t_bottom_hi_f]);
  node('title', {}, label, `Truck ${s.label}, brake forecast at its current speed (cautious calibration). The twin's numbers: ${s.t_now_hi_f} °F now${knots.length > 2 ? `, ${limit} °F at km ${km(fade)}` : ''}, ${s.t_bottom_hi_f} °F at the bottom. Between them the row reads a straight line.`);

  // Row: now at the truck, then each km ahead, then the bottom. Past the limit in red pen.
  const cell = (at, f, key = false) => node('text', { class: `t-val${key ? ' key' : ''}${f >= limit ? ' over' : ''}`, x: at, y: rowY(3) + 15, 'text-anchor': 'middle' }, svg.brakeRow, String(Math.round(f)));
  node('path', { class: 'now-mark', d: `M${cx - 5},${rowY(3)}L${cx + 5},${rowY(3)}L${cx},${rowY(3) + 5}Z` }, svg.brakeRow);
  cell(cx, s.t_now_hi_f, true);
  if (c < end - 50) {
    for (let k = Math.ceil(c / 1000); k * 1000 < end; k++) {
      const sx = x(k * 1000);
      if (sx - cx > 40 && x(end) - sx > 40) cell(sx, heatAt(knots, k * 1000));
    }
    cell(x(end), s.t_bottom_hi_f, true);
  }

  const dy = rowY(4) + RH / 2;
  const say = (text, at, cls, anchor = 'start') => node('text', { class: `dim-text ${cls}`, x: at, y: dy + 5, 'text-anchor': anchor }, svg.dimRow, text);
  if (fade == null) { say('No fade before the bottom at this speed', cx + 10, 'ok'); return; }
  // On the road: a revision cloud where the brakes are past the limit under both
  // calibrations; a highlighter where only the cautious one says so (watch, don't call).
  const from = Math.max(fade, c);
  if (end - from > 30) {
    if (both) {
      const cloud = node('path', { class: 'cloud', d: cloudPath([...roadPoints(from, end, -16), ...roadPoints(from, end, 16).reverse()]) }, svg.hazard);
      node('title', {}, cloud, `Truck ${s.label}: brakes past ${limit} °F under both calibrations from km ${km(from)} to the bottom, at its current speed`);
    } else {
      const hl = node('path', { class: 'hl', d: roadPath(from, end) }, svg.hazard);
      node('title', {}, hl, `Truck ${s.label}: past ${limit} °F only under the cautious calibration from km ${km(from)}. Watch, don't call.`);
    }
  }
  const cls = both ? 'red' : 'ink';
  if (fade <= c + 30 || s.eta_fade_s <= 0) { say(fade < c - 30 ? `Brakes past the limit since km ${km(fade)}` : `Brakes at the fade limit now, km ${km(fade)}`, cx + 10, cls); return; }
  // In the table: a dimension from the truck to its fade point, with extension lines.
  const fx = x(fade);
  node('line', { class: `ext ${cls}`, x1: fx, x2: fx, y1: y(heightAt(fade)) + 4, y2: rowY(5) }, svg.dimRow);
  node('line', { class: `ext ${cls}`, x1: cx, x2: cx, y1: rowY(4), y2: rowY(5) }, svg.dimRow);
  node('line', { class: `dim ${cls}`, x1: cx, x2: fx, y1: dy, y2: dy }, svg.dimRow);
  node('path', { class: `head ${cls}`, d: `M${cx},${dy}l8,-3.5v7Z M${fx},${dy}l-8,-3.5v7Z` }, svg.dimRow);
  const eta = Number.isFinite(s.eta_fade_s) ? ` and ${dur(s.eta_fade_s)}` : '';
  const text = say(`${both ? 'Fade' : 'Cautious model: fade'} at km ${km(fade)}, ${km(fade - c)} km${eta} ahead`, (cx + fx) / 2, cls, 'middle');
  const w = text.getComputedTextLength();
  if (w + 24 > fx - cx) {
    if (fx + 10 + w < W - M.r) { text.setAttribute('x', fx + 10); text.setAttribute('text-anchor', 'start'); } else { text.setAttribute('x', cx - 10); text.setAttribute('text-anchor', 'end'); }
  }
}

function drawFadeLines(s) {
  drawAhead(s);
  const at = s?.coast_fade_at_hi_m;
  if (s && Number.isFinite(at) && at <= corridor.length_m && at !== s.fade_at_hi_m) {
    svg.ghost.style.transform = `translateX(${x(at).toFixed(1)}px)`;
    svg.ghost.setAttribute('opacity', 1);
    svg.ghostText.textContent = 'if coasting';
  } else svg.ghost.setAttribute('opacity', 0);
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

function drawStrip() {
  const s = trucks.get(selected);
  if (!s || !Number.isFinite(s.t_now_hi_f)) {
    $('sel-name').textContent = s ? name(s) : 'No truck yet';
    $('sel-desc').textContent = s ? 'Waiting for the brake model.' : 'Click a truck to read its brakes.';
    for (const id of ['now-text', 'bottom-text', 'adv-num', 'f-bottom', 'f-latency', 'f-coast']) $(id).textContent = '–';
    for (const id of ['now-text', 'bottom-text']) $(id).classList.remove('over');
    return;
  }
  const st = stateOf(s);
  const engine = s.ignition ? 'engine braking assumed in gear' : 'ignition off: no engine braking';
  $('sel-name').textContent = name(s);
  $('sel-desc').textContent = `${tonnes(s)}${s.truck_desc ? ` ${s.truck_desc.replace(/^\d+ t /, '')}` : ''}, ${engine}.`;
  $('now-text').textContent = `${s.t_now_lo_f}–${s.t_now_hi_f} °F`;
  $('bottom-text').textContent = `${s.t_bottom_lo_f}–${s.t_bottom_hi_f} °F`;
  $('now-text').classList.toggle('over', s.t_now_lo_f > (s.fade_limit_f ?? 500));
  $('bottom-text').classList.toggle('over', st === 'red' || st === 'off');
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
