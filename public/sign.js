// Fade Line roadside sign (proposed pilot): the traffic post's HOT_TRUCK_INBOUND
// alerts on an amber dot-matrix board. Same data as /police.html, live from
// /stream or the recorded run at ?replay. The board draws a 5×7 LED font on a
// canvas; it shows the truck nearest the bottom, or ALL CLEAR dimmed.
const STALE_MS = 300_000;
const $ = (id) => document.getElementById(id);
const states = new Map();
const hot = new Map();
let lastEventTs = 0;
let lastRecordAt = 0;
let connected = false;

// Classic 5×7 LED font: five column bytes per glyph, bit 0 at the top.
const FONT = {
  ' ': [0, 0, 0, 0, 0], '·': [0, 0, 0x08, 0, 0], ':': [0, 0x36, 0x36, 0, 0], '-': [8, 8, 8, 8, 8], '+': [8, 8, 0x3E, 8, 8], '.': [0, 0x60, 0x60, 0, 0],
  0: [0x3E, 0x51, 0x49, 0x45, 0x3E], 1: [0, 0x42, 0x7F, 0x40, 0], 2: [0x42, 0x61, 0x51, 0x49, 0x46], 3: [0x21, 0x41, 0x45, 0x4B, 0x31],
  4: [0x18, 0x14, 0x12, 0x7F, 0x10], 5: [0x27, 0x45, 0x45, 0x45, 0x39], 6: [0x3C, 0x4A, 0x49, 0x49, 0x30], 7: [0x01, 0x71, 0x09, 0x05, 0x03],
  8: [0x36, 0x49, 0x49, 0x49, 0x36], 9: [0x06, 0x49, 0x49, 0x29, 0x1E],
  A: [0x7C, 0x12, 0x11, 0x12, 0x7C], B: [0x7F, 0x49, 0x49, 0x49, 0x36], C: [0x3E, 0x41, 0x41, 0x41, 0x22], D: [0x7F, 0x41, 0x41, 0x22, 0x1C],
  E: [0x7F, 0x49, 0x49, 0x49, 0x41], F: [0x7F, 0x09, 0x09, 0x09, 0x01], G: [0x3E, 0x41, 0x49, 0x49, 0x7A], H: [0x7F, 0x08, 0x08, 0x08, 0x7F],
  I: [0, 0x41, 0x7F, 0x41, 0], J: [0x20, 0x40, 0x41, 0x3F, 0x01], K: [0x7F, 0x08, 0x14, 0x22, 0x41], L: [0x7F, 0x40, 0x40, 0x40, 0x40],
  M: [0x7F, 0x02, 0x0C, 0x02, 0x7F], N: [0x7F, 0x04, 0x08, 0x10, 0x7F], O: [0x3E, 0x41, 0x41, 0x41, 0x3E], P: [0x7F, 0x09, 0x09, 0x09, 0x06],
  Q: [0x3E, 0x41, 0x51, 0x21, 0x5E], R: [0x7F, 0x09, 0x19, 0x29, 0x46], S: [0x46, 0x49, 0x49, 0x49, 0x31], T: [0x01, 0x01, 0x7F, 0x01, 0x01],
  U: [0x3F, 0x40, 0x40, 0x40, 0x3F], V: [0x1F, 0x20, 0x40, 0x20, 0x1F], W: [0x3F, 0x40, 0x38, 0x40, 0x3F], X: [0x63, 0x14, 0x08, 0x14, 0x63],
  Y: [0x07, 0x08, 0x70, 0x08, 0x07], Z: [0x61, 0x51, 0x49, 0x45, 0x43],
};
const COLS = 124; // 20 characters of 6 columns, plus a margin
const ROWS = 31;
const LINE_Y = [2, 12, 22]; // top row of each of the three 7-row lines

const canvas = $('board');
const ctx = canvas.getContext('2d');
let shown = null; // { lines, dim } on the board now
let blankUntil = 0;

function pixels(lines) {
  const on = new Set();
  lines.forEach((text, li) => {
    const chars = [...text.toUpperCase()].map((ch) => FONT[ch] ?? FONT[' ']);
    const width = chars.length * 6 - 1;
    let col = Math.floor((COLS - width) / 2);
    for (const glyph of chars) {
      glyph.forEach((bits, gx) => {
        for (let r = 0; r < 7; r++) if (bits & (1 << r)) on.add((LINE_Y[li] + r) * COLS + col + gx);
      });
      col += 6;
    }
  });
  return on;
}

function paint() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const pitch = Math.min(w / COLS, h / ROWS);
  const ox = (w - pitch * COLS) / 2;
  const oy = (h - pitch * ROWS) / 2;
  const r = pitch * 0.36;
  const blank = performance.now() < blankUntil;
  const on = blank || !shown ? new Set() : pixels(shown.lines);
  // Unlit LEDs first, then the lit ones with a little bloom.
  ctx.fillStyle = 'rgba(255, 176, 0, 0.07)';
  ctx.beginPath();
  for (let i = 0; i < COLS * ROWS; i++) {
    if (on.has(i)) continue;
    const cx = ox + (i % COLS + 0.5) * pitch;
    const cy = oy + (Math.floor(i / COLS) + 0.5) * pitch;
    ctx.moveTo(cx + r, cy);
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
  }
  ctx.fill();
  if (!on.size) return;
  ctx.globalAlpha = shown.dim ? 0.3 : 1;
  ctx.fillStyle = '#FFB000';
  ctx.shadowColor = 'rgba(255, 176, 0, 0.55)';
  ctx.shadowBlur = pitch * 0.7;
  ctx.beginPath();
  for (const i of on) {
    const cx = ox + (i % COLS + 0.5) * pitch;
    const cy = oy + (Math.floor(i / COLS) + 0.5) * pitch;
    ctx.moveTo(cx + r, cy);
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.globalAlpha = 1;
}

const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
function message() {
  const live = [...hot.values()].filter((a) => {
    const s = states.get(a.device_id);
    const seen = s?.descent_id === a.descent_id ? s.event_ts : a.event_ts;
    return a.state === 'FIRING' && lastEventTs - seen < STALE_MS;
  }).map((a) => {
    const s = states.get(a.device_id);
    const now = s?.descent_id === a.descent_id ? s : null;
    return { a, eta: now ? now.eta_bottom_s : a.eta_bottom_s - (lastEventTs - a.event_ts) / 1000, bottom: (now ?? a).zone_kind === 'bottom' };
  }).sort((p, q) => p.eta - q.eta);
  if (!live.length) return { key: 'clear', lines: ['', 'ALL CLEAR', ''], dim: true };
  const { a, eta, bottom } = live[0];
  const more = live.length > 1 ? ` +${live.length - 1}` : '';
  return {
    key: a.episode_id,
    lines: ['HOT TRUCK INBOUND', bottom ? 'ARRIVING NOW' : `${mmss(Math.max(0, eta))} · HEAVY VEHICLE`, `ADVISORY${more}`],
    dim: false,
  };
}

let lastKey = null;
function render() {
  const m = message();
  if (m.key !== lastKey) {
    // A new message flips like a real board: 150 ms blank first.
    if (lastKey !== null && !matchMedia('(prefers-reduced-motion: reduce)').matches) blankUntil = performance.now() + 150;
    lastKey = m.key;
    $('board-text').textContent = m.lines.filter(Boolean).join('. ');
  }
  shown = m;
  paint();
  if (performance.now() < blankUntil) setTimeout(paint, 160);
}

function keep(rec) {
  const v = rec.value;
  if (rec.kind === 'state') {
    const old = states.get(v.device_id);
    if (!old || v.event_ts >= old.event_ts || v.descent_id !== old.descent_id) states.set(v.device_id, v);
  } else if (rec.kind === 'police') hot.set(v.episode_id, v);
  if (Number.isFinite(v.event_ts)) lastEventTs = Math.max(lastEventTs, v.event_ts);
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
    render();
  });
  es.addEventListener('record', (m) => { keep(JSON.parse(m.data)); lastRecordAt = Date.now(); render(); });
}

addEventListener('resize', paint);
render();
setInterval(render, 1000);
if (FadeReplay.on) {
  FadeReplay.start({ onReset: () => { states.clear(); hot.clear(); lastEventTs = 0; render(); }, onRecord: (r) => keep(r), idleText: '' });
} else {
  connect();
  setInterval(tickStatus, 1000);
  FadeReplay.offer();
}
