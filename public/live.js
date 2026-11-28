// Pipe check: shows what the backend streams. Text only (no HTML from data).
const $ = (id) => document.getElementById(id);
const trucks = new Map();
let count = 0;

const time = (ms) => new Date(ms).toLocaleTimeString();

function row(cells) {
  const tr = document.createElement('tr');
  for (const c of cells) {
    const td = document.createElement('td');
    td.textContent = c;
    tr.append(td);
  }
  return tr;
}

function renderTrucks() {
  $('trucks').replaceChildren(...[...trucks.values()].map((e) => row([
    e.label ? `${e.label} (sim)` : '—', e.device_id, time(e.event_ts), `${Number(e.speed_kmh).toFixed(1)} km/h`,
    e.ignition ? 'on' : 'off', `${Number(e.lat).toFixed(5)}, ${Number(e.lon).toFixed(5)}`,
  ])));
}

function keep(e) {
  const old = trucks.get(e.device_id);
  if (!old || e.event_ts >= old.event_ts) trucks.set(e.device_id, e);
}

function addFeed({ kind, key, value }) {
  const li = document.createElement('li');
  const what = kind === 'event'
    ? `${value.packet_type} #${value.frame_no} ${Number(value.speed_kmh).toFixed(1)} km/h ign ${value.ignition ? 1 : 0}`
    : JSON.stringify(value).slice(0, 160);
  li.textContent = `${time(value.event_ts)}  ${kind.padEnd(6)} ${key ?? ''}  ${what}`;
  $('feed').prepend(li);
  while ($('feed').children.length > 50) $('feed').lastChild.remove();
}

const es = new EventSource('/stream');
es.addEventListener('open', () => { $('status').textContent = 'live'; });
es.addEventListener('error', () => { $('status').textContent = 'reconnecting…'; });
es.addEventListener('snapshot', (m) => {
  trucks.clear();
  for (const t of Object.values(JSON.parse(m.data).trucks)) if (t.event) keep(t.event);
  renderTrucks();
});
es.addEventListener('record', (m) => {
  const r = JSON.parse(m.data);
  if (r.kind === 'event') { keep(r.value); renderTrucks(); }
  $('count').textContent = ++count;
  addFeed(r);
});
