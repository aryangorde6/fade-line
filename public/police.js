// Fade Line traffic-post view: the police route. Shows HOT_TRUCK_INBOUND
// alerts (a truck still RED, or with its engine off, about 10 minutes from the
// bottom) with a live ETA from the truck's brake states. Live from /stream, or
// the recorded run at ?replay (public/replay.js). Text only through textContent.
const STALE_MS = 300_000; // event time without news before a card is dropped
const WHY = {
  FADE_RISK: (s) => `Brakes past the fade limit under both models${Number.isFinite(s?.t_now_hi_f) ? ` (now ${s.t_now_lo_f}–${s.t_now_hi_f} °F)` : ''}.`,
  ENGINE_OFF: () => 'Ignition off while rolling: no engine braking.',
};

const $ = (id) => document.getElementById(id);
const states = new Map(); // device_id → latest brake state
const hot = new Map(); // episode_id → latest HOT_TRUCK_INBOUND record
const log = []; // cleared episodes, newest first
const acked = new Set();
const cardEls = new Map();
let lastEventTs = 0;
let lastRecordAt = 0;
let connected = false;

function el(tag, cls, text, parent) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  if (parent) parent.append(n);
  return n;
}
const km = (m) => (m / 1000).toFixed(1);
const SVG_NS = 'http://www.w3.org/2000/svg';
function node(tag, attrs = {}, parent = null, text = null) {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  if (parent) parent.append(n);
  return n;
}
function ico(id, parent) {
  const s = node('svg', { class: 'ico', 'aria-hidden': 'true' });
  node('use', { href: `#i-${id}` }, s);
  parent.append(s);
}

// ---- the approach: the last 7 km above the post, side view ----------------
const AW = 1000;
const AH = 170;
const AM = { l: 16, r: 92, t: 44, b: 26 };
const SPAN_M = 7000;
let corridor = null;
const ap = { svg: null, trucks: null, from: 0 };
function heightAt(c) {
  const p = corridor.points;
  if (c <= p[0].c) return p[0].h;
  for (let i = 1; i < p.length; i++) if (c <= p[i].c) return p[i - 1].h + ((c - p[i - 1].c) / (p[i].c - p[i - 1].c)) * (p[i].h - p[i - 1].h);
  return p.at(-1).h;
}
let hLo = 0;
let hHi = 1;
const ax = (c) => AM.l + ((c - ap.from) / SPAN_M) * (AW - AM.l - AM.r);
const ay = (h) => AM.t + ((hHi - h) / (hHi - hLo)) * (AH - AM.t - AM.b);
function road(a, b) {
  const pts = [[a, heightAt(a)], ...corridor.points.filter((p) => p.c > a && p.c < b).map((p) => [p.c, p.h]), [b, heightAt(b)]];
  return pts.map(([c, h], i) => `${i ? 'L' : 'M'}${ax(c).toFixed(1)},${ay(h).toFixed(1)}`).join(' ');
}
function drawApproach() {
  const L = corridor.length_m;
  ap.from = L - SPAN_M;
  const hs = corridor.points.filter((p) => p.c >= ap.from).map((p) => p.h);
  hLo = Math.min(...hs) - 10;
  hHi = Math.max(...hs) + 10;
  const svg = ap.svg = $('approach');
  for (const z of corridor.zones.filter((zz) => zz.kind === 'bottom')) {
    node('rect', { class: 'ap-zone', x: ax(z.from_m), y: AM.t - 18, width: ax(z.to_m) - ax(z.from_m), height: AH - AM.t - AM.b + 18 }, svg);
  }
  node('path', { class: 'ap-ground', d: `${road(ap.from, L)} L${ax(L)},${AH - AM.b} L${ax(ap.from)},${AH - AM.b} Z` }, svg);
  node('path', { class: 'ap-road', d: road(ap.from, L) }, svg);
  for (const t of corridor.tunnels ?? []) {
    if (t.to_m <= ap.from) continue;
    const d = road(Math.max(ap.from, t.from_m), t.to_m);
    node('path', { class: 'ap-tunnel', d }, svg);
    node('path', { class: 'ap-tunnel-hidden', d }, svg);
  }
  for (let k = 0; k <= SPAN_M / 1000; k++) {
    const c = L - k * 1000;
    node('text', { class: 'ap-axis', x: ax(c), y: AH - 6, 'text-anchor': 'middle' }, svg, k === 0 ? '0 km' : String(k));
  }
  // The post itself, at the end of the corridor.
  const px = ax(L);
  node('line', { class: 'ap-post', x1: px, x2: px, y1: 10, y2: AH - AM.b }, svg);
  node('text', { class: 'ap-post-text', x: px - 8, y: 22, 'text-anchor': 'end' }, svg, 'TRAFFIC POST');
  node('text', { class: 'ap-axis', x: px - 8, y: 38, 'text-anchor': 'end' }, svg, 'you are here');
  ap.trucks = node('g', {}, svg);
}
function drawApproachTrucks(liveHot) {
  if (!ap.trucks) return;
  ap.trucks.replaceChildren();
  const L = corridor.length_m;
  const hotBy = new Map(liveHot.map((a) => [a.device_id, a]));
  // Hot trucks 30 s apart sit ~40 px apart: the leading one's chip goes right of
  // its stem, the next one's left, any others in a higher lane, so none overlap.
  const lead = [...states.values()].filter((s) => hotBy.has(s.device_id)).sort((p, q) => q.chainage_m - p.chainage_m).map((s) => s.device_id);
  for (const s of states.values()) {
    if (!Number.isFinite(s.chainage_m) || s.chainage_m < ap.from || s.chainage_m > L || lastEventTs - s.event_ts > 120_000) continue;
    const a = hotBy.get(s.device_id);
    const g = node('g', { class: `ap-truck${a ? ' hot' : ''}`, transform: `translate(${ax(s.chainage_m).toFixed(1)},${ay(heightAt(s.chainage_m)).toFixed(1)})` }, ap.trucks);
    node('circle', { r: a ? 7 : 4.5 }, g);
    if (a) {
      const label = `${s.label ?? '?'} ${s.zone_kind === 'bottom' ? 'arriving' : `in ${mmss(Math.max(0, s.eta_bottom_s))}`}`;
      const i = lead.indexOf(s.device_id);
      const cx = i === 0 ? 30 : i === 1 ? -30 : 0;
      const cy = i > 1 ? -70 : -44;
      node('line', { class: 'ap-stem', x1: 0, x2: 0, y1: -9, y2: cy + 20 }, g);
      node('rect', { class: 'ap-chip', x: cx - 40, y: cy, width: 80, height: 20, rx: 2 }, g);
      node('text', { class: 'ap-chip-text', x: cx, y: cy + 14.5, 'text-anchor': 'middle' }, g, label);
    }
  }
}
const clock = (ts) => new Date(ts).toLocaleTimeString('en-GB');
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const truckName = (a) => `Truck ${a.label ?? '?'} (sim)`;

function keep(rec) {
  const v = rec.value;
  if (rec.kind === 'state') {
    const old = states.get(v.device_id);
    if (!old || v.event_ts >= old.event_ts || v.descent_id !== old.descent_id) states.set(v.device_id, v);
  } else if (rec.kind === 'police') {
    const had = hot.get(v.episode_id);
    if (v.state === 'CLEARED' && had?.state !== 'CLEARED') {
      log.unshift({ ts: v.event_ts, text: `${truckName(v)}: ${v.reasons?.length ? 'reached the end of the descent' : 'stood down (fleet alerts cleared)'}` });
      log.length = Math.min(log.length, 20);
    }
    hot.set(v.episode_id, v);
  }
  if (Number.isFinite(v.event_ts)) lastEventTs = Math.max(lastEventTs, v.event_ts);
}

function card(a) {
  const s0 = states.get(a.device_id);
  const s = s0?.descent_id === a.descent_id ? s0 : null;
  const eta = s ? s.eta_bottom_s : a.eta_bottom_s - (lastEventTs - a.event_ts) / 1000;
  const div = el('article', 'hot');
  const engineOff = a.reasons?.includes('ENGINE_OFF');
  const h = el('h3', null, null, div);
  ico(engineOff ? 'off' : 'red', h);
  h.append('HOT TRUCK INBOUND');
  const speed = Math.round((s ?? a).speed_kmh);
  el('p', 'who', `${truckName(a)}, ${a.mass_kg ? `${Math.round(a.mass_kg / 1000)} t` : '–'}, ${speed} km/h`, div);
  for (const r of a.reasons ?? []) el('p', 'why', (WHY[r] ?? (() => r))(s ?? a), div);
  const doLine = el('p', 'do', null, div);
  el('strong', null, 'Do: ', doLine);
  doLine.append('hold traffic at the merge, move stopped vehicles off the carriageway, keep the shoulder clear.');
  const box = el('div', 'eta', null, div);
  const atBottom = (s ?? a).zone_kind === 'bottom';
  if (atBottom) div.classList.add('arrived');
  el('span', 'num', atBottom ? 'ARRIVING' : Number.isFinite(eta) ? mmss(Math.max(0, eta)) : '–', box);
  const left = s ? `, ${km(Math.max(0, s.eta_bottom_s * s.speed_kmh / 3.6))} km` : '';
  el('span', 'label', atBottom ? 'in the bottom zone' : `to the bottom${left}`, box);
  const meta = el('div', 'meta', null, div);
  const lat = (a.decided_ts - (a.sent_ts ?? a.event_ts)) / 1000;
  el('span', null, `Alerted ${clock(a.event_ts)} at km ${km(a.chainage_m)}${lat >= 0 && lat < 60 ? `, ${lat < 1 ? `${Math.round(lat * 1000)} ms` : `${lat.toFixed(1)} s`} after the packet` : ''}.`, meta);
  const btn = el('button', null, acked.has(a.episode_id) ? 'Acknowledged' : 'Acknowledge', meta);
  btn.type = 'button';
  btn.addEventListener('click', () => { acked.add(a.episode_id); render(); });
  if (acked.has(a.episode_id)) div.classList.add('acked');
  return div;
}

function render() {
  const live = [...hot.values()].filter((a) => {
    const s = states.get(a.device_id);
    const seen = s?.descent_id === a.descent_id ? s.event_ts : a.event_ts;
    return a.state === 'FIRING' && lastEventTs - seen < STALE_MS;
  }).sort((a, b) => a.eta_bottom_s - b.eta_bottom_s);
  const want = new Set(live.map((a) => a.episode_id));
  for (const [id, n] of cardEls) if (!want.has(id)) { n.remove(); cardEls.delete(id); }
  const box = $('hot');
  live.forEach((a, i) => {
    let n = cardEls.get(a.episode_id);
    const fresh = card(a);
    if (n) { n.replaceChildren(...fresh.childNodes); n.className = fresh.className; n.style.animation = 'none'; } else { n = fresh; cardEls.set(a.episode_id, n); }
    if (box.children[i] !== n) box.insertBefore(n, box.children[i] ?? null);
  });
  $('count').textContent = live.length;
  $('empty').hidden = live.length > 0;
  drawApproachTrucks(live);
  const ol = $('log');
  ol.replaceChildren(...log.map((e) => {
    const li = el('li');
    el('span', 'num', clock(e.ts), li);
    li.append(e.text);
    return li;
  }));
  $('no-log').hidden = log.length > 0;
  if (lastEventTs) $('clock').textContent = clock(lastEventTs);
}

let pending = false;
function schedule() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; render(); });
}

function tickStatus() {
  const fresh = Date.now() - lastRecordAt < 30_000;
  $('pipe').className = `pipe ${!connected ? 'down' : fresh ? 'ok' : 'wait'}`;
  $('pipe-text').textContent = !connected ? 'reconnecting' : fresh ? 'pipeline OK' : 'connected, no data in 30 s';
}

function connect() {
  const es = new EventSource('/stream');
  es.addEventListener('open', () => { connected = true; tickStatus(); });
  es.addEventListener('error', () => { connected = false; tickStatus(); });
  es.addEventListener('snapshot', (m) => {
    const snap = JSON.parse(m.data);
    for (const t of Object.values(snap.trucks)) if (t.state) keep({ kind: 'state', value: t.state });
    for (const p of snap.police ?? []) keep({ kind: 'police', value: p });
    schedule();
  });
  es.addEventListener('record', (m) => {
    keep(JSON.parse(m.data));
    lastRecordAt = Date.now();
    schedule();
  });
}

function resetView() {
  states.clear();
  hot.clear();
  log.length = 0;
  acked.clear();
  lastEventTs = 0;
  schedule();
}

(async function init() {
  corridor = await (await fetch('/corridor.json')).json();
  drawApproach();
  render();
})();
render();
if (FadeReplay.on) {
  FadeReplay.start({ onReset: resetView, onRecord: (r) => { keep(r); schedule(); }, idleText: 'No hot trucks inbound.' });
} else {
  connect();
  setInterval(tickStatus, 1000);
  FadeReplay.offer();
}
