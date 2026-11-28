// Fade Line desk view. Live from /stream (Server-Sent Events), or at /?replay a
// recorded run of the pipeline played back with its own timing. All text goes
// in through textContent and SVG through createElementNS: no HTML from data.
const SVG_NS = 'http://www.w3.org/2000/svg';
const W = 1200;
const H = 460;
const M = { l: 60, r: 24, t: 52, b: 40 };
const BAND_M = 3000; // heat ribbon length behind each truck
const STALE_MS = 120_000; // event time without news before a truck leaves the screen
const REPLAY = new URLSearchParams(location.search).has('replay');
const RECORDING = '/recorded/run.json';
const MAX_GAP_MS = 5000; // longer silences in a recording are shortened on playback

const $ = (id) => document.getElementById(id);
const svg = $('profile');
const STATE_INFO = {
  off: { word: 'ENGINE OFF', mark: '⛔', cls: 's-off', rank: 0 },
  red: { word: 'RED', mark: '■', cls: 's-red', rank: 1 },
  amber: { word: 'AMBER', mark: '▲', cls: 's-amber', rank: 2 },
  green: { word: 'GREEN', mark: '●', cls: 's-green', rank: 3 },
  none: { word: 'NO MODEL', mark: '○', cls: 's-none', rank: 4 },
};
const COLOR = { off: 'var(--red)', red: 'var(--red)', amber: 'var(--amber)', green: 'var(--green)', none: 'var(--muted)' };

let corridor = null;
const trucks = new Map(); // device_id → latest brake state (or packet, before the twin has one)
const alerts = new Map(); // episode_id → latest alert record
const acked = new Set();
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
function drawProfile() {
  hMin = Math.floor((Math.min(...corridor.points.map((p) => p.h)) - 40) / 100) * 100;
  hMax = Math.ceil((Math.max(...corridor.points.map((p) => p.h)) + 20) / 100) * 100;
  const defs = node('defs', {}, svg);
  const hatch = node('pattern', { id: 'hatch', width: 8, height: 8, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
  node('rect', { width: 8, height: 8, fill: '#FF5A4F' }, hatch);
  node('rect', { width: 3, height: 8, fill: '#9E322C' }, hatch);

  const grid = node('g', {}, svg);
  for (let h = hMin; h <= hMax; h += 100) {
    node('line', { class: 'grid-line', x1: M.l, x2: W - M.r, y1: y(h), y2: y(h) }, grid);
    node('text', { class: 'axis-text', x: M.l - 8, y: y(h) + 4, 'text-anchor': 'end' }, grid, `${h} m`);
  }
  for (let k = 0; k * 1000 <= corridor.length_m; k++) {
    node('line', { class: 'grid-line', x1: x(k * 1000), x2: x(k * 1000), y1: M.t, y2: H - M.b }, grid);
    node('text', { class: 'axis-text', x: x(k * 1000), y: H - M.b + 18, 'text-anchor': 'middle' }, grid, k === 0 ? 'km 0' : String(k));
  }
  for (const z of corridor.zones.filter((zz) => zz.kind === 'bottom')) {
    node('rect', { class: 'zone-bottom', x: x(z.from_m), y: M.t, width: x(z.to_m) - x(z.from_m), height: H - M.t - M.b }, svg);
    node('text', { class: 'zone-text', x: (x(z.from_m) + x(z.to_m)) / 2, y: M.t + 14, 'text-anchor': 'middle' }, svg, 'BOTTOM');
  }
  const ground = `${roadPath(0, corridor.length_m)} L${x(corridor.length_m)},${H - M.b} L${x(0)},${H - M.b} Z`;
  node('path', { class: 'terrain', d: ground }, svg);
  node('path', { class: 'ridge', d: roadPath(0, corridor.length_m) }, svg);
  node('path', { class: 'road', d: roadPath(0, corridor.length_m) }, svg);
  for (const t of corridor.tunnels ?? []) {
    node('path', { class: 'tunnel', d: roadPath(t.from_m, t.to_m) }, svg);
    node('text', { class: 'zone-text', x: x((t.from_m + t.to_m) / 2), y: y(heightAt(t.from_m)) - 14, 'text-anchor': 'middle' }, svg, 'ADOSHI TUNNEL');
  }
  const exaggeration = ((H - M.t - M.b) / (hMax - hMin)) / ((W - M.l - M.r) / corridor.length_m);
  node('text', { class: 'axis-text', x: W - M.r, y: H - 6, 'text-anchor': 'end' }, svg, `vertical ×${Math.round(exaggeration)} · ${Math.round(corridor.drop_m)} m drop over ${km(corridor.length_m)} km`);

  svg.bands = node('g', {}, svg);
  svg.ghost = node('g', { class: 'fade ghost', opacity: 0 }, svg);
  node('title', {}, svg.ghost, 'If the truck is coasting in neutral (no engine braking)');
  node('line', { y1: M.t - 4, y2: H - M.b }, svg.ghost);
  svg.ghostText = node('text', { y: H - M.b - 8, x: 6 }, svg.ghost, '');
  svg.fade = node('g', { class: 'fade', opacity: 0 }, svg);
  node('line', { y1: M.t - 16, y2: H - M.b }, svg.fade);
  svg.fadeText = node('text', { y: M.t - 22, x: 0, 'text-anchor': 'middle' }, svg.fade, '');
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
  const live = new Set();
  // Chips of trucks close together stack upwards instead of overlapping.
  const level = new Map();
  let prev = null;
  for (const s of onRoad().sort((a, b) => a.chainage_m - b.chainage_m)) {
    const lv = prev && x(s.chainage_m) - x(prev.chainage_m) < 54 ? level.get(prev.device_id) + 1 : 0;
    level.set(s.device_id, lv);
    prev = s;
  }
  for (const s of onRoad()) {
    live.add(s.device_id);
    let d = drawn.get(s.device_id);
    if (!d) {
      const band = node('path', { class: 'band-line' }, svg.bands);
      const g = node('g', { class: 'truck', tabindex: 0, role: 'button' }, svg.trucks);
      node('circle', { class: 'ring', r: 12 }, g);
      g.stem = node('line', { class: 'stem', x1: 0, x2: 0, y1: -8, y2: -18 }, g);
      g.shape = node('path', {}, g);
      g.chipBg = node('rect', { class: 'chip-bg', x: -24, y: -38, width: 48, height: 20, rx: 4 }, g);
      g.chip = node('text', { class: 'chip', y: -23, 'text-anchor': 'middle' }, g, '');
      g.title = node('title', {}, g, '');
      const pick = () => { userPicked = true; select(s.device_id); };
      g.addEventListener('click', pick);
      g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      d = { g, band };
      drawn.set(s.device_id, d);
    }
    const st = stateOf(s);
    const c = Math.min(s.chainage_m, corridor.length_m);
    d.g.style.transform = `translate(${x(c).toFixed(1)}px, ${y(heightAt(c)).toFixed(1)}px)`;
    d.g.classList.toggle('selected', s.device_id === selected);
    d.g.setAttribute('aria-label', `${name(s)}, ${STATE_INFO[st].word}`);
    d.g.chip.textContent = `${s.label ?? '?'} ${tonnes(s).replace(' ', '')}`;
    const up = level.get(s.device_id) * 24;
    d.g.chipBg.setAttribute('y', -38 - up);
    d.g.chip.setAttribute('y', -23 - up);
    d.g.stem.setAttribute('y2', -18 - up);
    d.g.title.textContent = `${name(s)} · ${STATE_INFO[st].word}`;
    // A shape per state, so colour is never the only signal.
    const shapes = { green: 'M-6,0a6,6 0 1,0 12,0a6,6 0 1,0 -12,0', amber: 'M0,-7L7,6H-7Z', red: 'M-6,-6H6V6H-6Z', off: 'M-6,0a6,6 0 1,0 12,0a6,6 0 1,0 -12,0', none: 'M-5,0a5,5 0 1,0 10,0a5,5 0 1,0 -10,0' };
    d.g.shape.setAttribute('d', shapes[st]);
    d.g.shape.setAttribute('fill', st === 'off' ? 'var(--bg)' : COLOR[st]);
    d.g.shape.setAttribute('stroke', COLOR[st]);
    d.g.shape.setAttribute('stroke-width', st === 'off' ? 3 : 1);
    d.band.setAttribute('d', roadPath(Math.max(0, c - BAND_M), Math.max(c, 1)));
    d.band.setAttribute('stroke', st === 'red' ? 'url(#hatch)' : COLOR[st]);
  }
  for (const [id, d] of drawn) {
    if (!live.has(id)) { d.g.remove(); d.band.remove(); drawn.delete(id); }
  }
  $('empty').hidden = live.size > 0;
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
  if (show(svg.fade, s?.fade_at_hi_m)) {
    const both = s.peak_lo_f > s.fade_limit_f;
    const eta = !Number.isFinite(s.eta_fade_s) ? '' : s.eta_fade_s <= 0 ? ' · now' : ` · ${s.eta_fade_s} s`;
    svg.fadeText.textContent = `FADE LINE${both ? '' : ' (cautious model)'} · km ${km(s.fade_at_hi_m)}${eta}`;
  }
  if (show(svg.ghost, s?.coast_fade_at_hi_m) && s.coast_fade_at_hi_m !== s.fade_at_hi_m) {
    svg.ghostText.textContent = 'if coasting';
  } else svg.ghostText.textContent = '';
}

const rowEls = new Map(); // device_id → <tr>, reused so a click is never lost to a re-render
function drawList() {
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
    c0.className = st.cls;
    c0.textContent = `${st.mark} ${st.word}`;
    c1.textContent = `${s.label ?? '?'} (sim)`;
    c2.textContent = s.mass_kg ? Math.round(s.mass_kg / 1000) : '–';
    c3.textContent = Math.round(s.speed_kmh);
    c4.textContent = Number.isFinite(s.safe_kmh) ? `→${s.safe_kmh}` : '–';
    tr.classList.toggle('selected', s.device_id === selected);
    if (body.children[i] !== tr) body.insertBefore(tr, body.children[i] ?? null);
  });
}

function setBar(el, lo, hi, st) {
  const scale = (f) => Math.max(0, Math.min(100, ((f - 100) / 800) * 100)); // 100–900 °F
  const band = el.querySelector('.band');
  band.className = `band ${st === 'off' ? 'red' : st}`;
  band.style.left = `${scale(lo)}%`;
  band.style.width = `${Math.max(1, scale(hi) - scale(lo))}%`;
  el.querySelector('.fade-mark').style.left = `${scale(500)}%`;
}

function drawStrip() {
  const s = trucks.get(selected);
  if (!s || !Number.isFinite(s.t_now_hi_f)) {
    $('sel-name').textContent = s ? `${name(s)} · waiting for the brake model` : 'no truck yet';
    return;
  }
  const st = stateOf(s);
  const engine = s.ignition ? 'engine braking assumed in gear' : 'ignition off: no engine braking';
  $('sel-name').textContent = `${name(s)} · ${tonnes(s)}${s.truck_desc ? ` · ${s.truck_desc.replace(/^\d+ t /, '')}` : ''} · ${engine}`;
  $('now-text').textContent = `${s.t_now_lo_f}–${s.t_now_hi_f} °F`;
  $('bottom-text').textContent = `${s.t_bottom_lo_f}–${s.t_bottom_hi_f} °F`;
  const nowSt = s.t_now_lo_f > 500 ? 'red' : s.t_now_hi_f > 500 ? 'amber' : 'green';
  setBar($('thermo-now'), s.t_now_lo_f, s.t_now_hi_f, nowSt);
  setBar($('thermo-bottom'), s.t_bottom_lo_f, s.t_bottom_hi_f, st === 'off' ? 'amber' : st);
  $('adv-num').textContent = s.safe_kmh > 0 ? s.safe_kmh : 'STOP';
  document.querySelector('#advisory .unit').hidden = !(s.safe_kmh > 0);
  const mins = Math.round(s.eta_bottom_s / 60);
  $('f-bottom').textContent = s.zone_kind === 'bottom' ? 'at the bottom' : `${km(corridor.length_m - s.chainage_m)} km · ${mins < 1 ? '<1' : mins} min`;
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
  if (a.rule === 'ENGINE_OFF') {
    div.classList.add('critical');
    html('h3', null, `⛔ ENGINE OFF WHILE ROLLING · ${name(a)}`, div);
    p(`Ignition off at km ${km(a.chainage_m)}, ${Math.round(a.speed_kmh)} km/h, inside the ghat.`);
    p('No engine braking; the air tanks stop refilling.');
    p('Call now: "Engine chalu karo, gear mein daalo."', 'script');
    p('(Start the engine, put it in gear.)', 'gloss');
  } else if (a.rule === 'FADE_RISK') {
    div.classList.add('red');
    html('h3', null, `■ RED · ${name(a)} · ${tonnes(s)}`, div);
    const n = s.descent_id === a.descent_id ? s : a; // live numbers while the same descent goes on
    const eta = Number.isFinite(n.eta_fade_s) ? `, in about ${n.eta_fade_s} s` : '';
    p(n.fade_at_hi_m == null || n.eta_fade_s <= 0 ? 'Brakes at the fade limit now.' : `Brakes reach fade at km ${km(n.fade_at_hi_m)} at ${Math.round(n.speed_kmh)} km/h${eta}.`);
    p(n.safe_kmh > 0 ? `Safe speed now: ${n.safe_kmh} km/h, low gear.` : 'Stop at the next safe place and let the brakes cool.');
    p(n.safe_kmh > 0 ? `Call script: "Speed ${n.safe_kmh} pe lao, gear neeche karo."` : 'Call script: "Gaadi side mein roko, brake thande hone do."', 'script');
    p(n.safe_kmh > 0 ? `(Slow to ${n.safe_kmh}, shift down.)` : '(Pull over, let the brakes cool.)', 'gloss');
  } else {
    div.classList.add('amber');
    html('h3', null, `▲ Over safe speed · ${name(a)}`, div);
    p(`${Math.round(a.speed_kmh)} km/h, faster than even the optimistic model allows, for 20 s. Advisory ${a.safe_kmh} km/h.`);
  }
  const meta = html('div', 'meta', null, div);
  const lat = (a.decided_ts - (a.sent_ts ?? a.event_ts)) / 1000;
  const how = a.rule === 'ENGINE_OFF' ? 'on the ignition-off packet' : `raised at km ${km(a.chainage_m)}`;
  html('span', null, `${a.late ? 'late (history) · ' : ''}${how}${lat >= 0 && lat < 60 ? ` · ${lat.toFixed(1)} s` : ''}`, meta);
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

function keep(rec) {
  const v = rec.value;
  if (rec.kind === 'state' || (rec.kind === 'event' && !trucks.get(v.device_id)?.twin_ver)) {
    const old = trucks.get(v.device_id);
    if (!old || v.event_ts >= old.event_ts || (old.descent_id && v.descent_id !== old.descent_id)) trucks.set(v.device_id, v);
  } else if (rec.kind === 'alert') {
    alerts.set(v.episode_id, v);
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
  $('pipe-text').textContent = !connected ? 'reconnecting' : fresh ? 'pipeline OK' : 'connected · no data in 30 s';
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
    schedule();
  });
  es.addEventListener('record', (m) => {
    keep(JSON.parse(m.data));
    lastRecordAt = Date.now();
    schedule();
  });
}

// ---- recorded run ----------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resetView() {
  trucks.clear();
  alerts.clear();
  acked.clear();
  lastEventTs = 0;
  selected = null;
  userPicked = false;
  schedule();
}

async function offerReplay() {
  const res = await fetch(RECORDING, { method: 'HEAD' }).catch(() => null);
  if (res?.ok) $('replay-link').hidden = $('empty-replay').hidden = false;
}

async function replay() {
  const link = $('replay-link');
  link.textContent = 'Back to live';
  link.href = '/';
  link.hidden = false;
  $('live-pill').classList.add('replay');
  $('live-text').textContent = 'REPLAY';
  $('empty-text').textContent = 'Loading the recorded run…';
  const res = await fetch(RECORDING).catch(() => null);
  if (!res?.ok) {
    $('pipe').className = 'pipe down';
    $('pipe-text').textContent = 'no recorded run on this server';
    $('empty-text').textContent = 'No recorded run yet.';
    return;
  }
  const run = await res.json();
  const when = new Date(run.captured_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  $('pipe').className = 'pipe ok';
  $('pipe-text').textContent = `recorded ${when} · ${run.source}`;
  $('empty-text').textContent = 'Recorded run starting…';
  let due = 0;
  let prev = 0;
  const plan = run.records.map((r) => {
    due += Math.min(Math.max(0, r.t - prev), MAX_GAP_MS);
    prev = r.t;
    return [due, r];
  });
  for (;;) {
    resetView();
    const start = performance.now();
    for (const [at, r] of plan) {
      const wait = at - (performance.now() - start);
      if (wait > 0) await sleep(wait);
      keep(r);
      schedule();
    }
    await sleep(10_000); // hold the last frame, then play it again
  }
}

(async function init() {
  corridor = await (await fetch('/corridor.json')).json();
  drawProfile();
  render();
  if (REPLAY) {
    replay();
    return;
  }
  connect();
  setInterval(tickStatus, 1000);
  offerReplay();
})();
