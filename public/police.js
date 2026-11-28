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
  el('h3', null, `${engineOff ? '⛔ ' : '■ '}HOT TRUCK INBOUND`, div);
  const speed = Math.round((s ?? a).speed_kmh);
  el('p', 'who', `${truckName(a)} · ${a.mass_kg ? `${Math.round(a.mass_kg / 1000)} t` : '–'} · ${speed} km/h`, div);
  for (const r of a.reasons ?? []) el('p', 'why', (WHY[r] ?? (() => r))(s ?? a), div);
  const doLine = el('p', 'do', null, div);
  el('strong', null, 'Do: ', doLine);
  doLine.append('hold traffic at the merge · move stopped vehicles off the carriageway · keep the shoulder clear.');
  const box = el('div', 'eta', null, div);
  const atBottom = (s ?? a).zone_kind === 'bottom';
  if (atBottom) div.classList.add('arrived');
  el('span', 'num', atBottom ? 'ARRIVING' : Number.isFinite(eta) ? mmss(Math.max(0, eta)) : '–', box);
  const left = s ? ` · ${km(Math.max(0, s.eta_bottom_s * s.speed_kmh / 3.6))} km` : '';
  el('span', 'label', atBottom ? 'in the bottom zone' : `to the bottom${left}`, box);
  const meta = el('div', 'meta', null, div);
  const lat = (a.decided_ts - (a.sent_ts ?? a.event_ts)) / 1000;
  el('span', null, `alerted ${clock(a.event_ts)} at km ${km(a.chainage_m)}${lat >= 0 && lat < 60 ? ` · ${lat.toFixed(1)} s after the packet` : ''}`, meta);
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
  $('pipe-text').textContent = !connected ? 'reconnecting' : fresh ? 'pipeline OK' : 'connected · no data in 30 s';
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

render();
if (FadeReplay.on) {
  FadeReplay.start({ onReset: resetView, onRecord: (r) => { keep(r); schedule(); }, idleText: 'No hot trucks inbound.' });
} else {
  connect();
  setInterval(tickStatus, 1000);
  FadeReplay.offer();
}
