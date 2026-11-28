// Records a run from a Fade Line backend's /stream into public/recorded/run.json,
// which the screen plays back at /?replay. Start it, then play the demo through
// the pipeline; it stops after --idle seconds without records (or --max, or Ctrl-C).
//   node tools/record-run.js --source "Condense pipeline"
//   node tools/record-run.js --source "local dev check, not Condense" --url http://127.0.0.1:8787
// --source is required and is shown on the screen, so say honestly where the data came from.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createSseParser, recordsOf, formatRecording } from '../src/web/recording.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const { values: opt } = parseArgs({
  options: {
    source: { type: 'string' },
    url: { type: 'string' },
    out: { type: 'string', default: 'public/recorded/run.json' },
    idle: { type: 'string', default: '60' },
    max: { type: 'string', default: '1800' },
    'skip-snapshot': { type: 'boolean', default: false },
  },
});
if (!opt.source) throw new Error('--source is required (where the data came from, shown on the screen)');
const base = opt.url ?? (process.env.INGEST_URL ? new URL(process.env.INGEST_URL).origin : 'http://127.0.0.1:8787');
const idleMs = Number(opt.idle) * 1000;
const maxMs = Number(opt.max) * 1000;

const records = [];
const t0 = Date.now();
let lastAt = 0;
const stop = new AbortController();
const parse = createSseParser((event, data) => {
  if (event === 'snapshot' && opt['skip-snapshot']) return;
  const t = Date.now() - t0;
  for (const r of recordsOf(event, data)) records.push({ t, ...r });
  if (event === 'record') lastAt = Date.now();
  if (records.length && records.length % 100 === 0) console.log(`${records.length} records`);
});
const timer = setInterval(() => {
  const now = Date.now();
  if (now - t0 > maxMs || (lastAt && now - lastAt > idleMs)) stop.abort();
}, 1000);
process.on('SIGINT', () => stop.abort());

console.log(`recording ${base}/stream (stops ${opt.idle} s after the last record) …`);
try {
  const res = await fetch(`${base}/stream`, { signal: stop.signal, headers: { Accept: 'text/event-stream' } });
  if (!res.ok) throw new Error(`/stream answered ${res.status}`);
  const dec = new TextDecoder();
  for await (const chunk of res.body) parse(dec.decode(chunk, { stream: true }));
} catch (e) {
  if (!stop.signal.aborted) throw e;
} finally {
  clearInterval(timer);
}

if (!records.some((r) => r.kind === 'state')) {
  console.log('no brake states recorded: nothing written');
  process.exit(1);
}
mkdirSync(path.dirname(opt.out), { recursive: true });
writeFileSync(opt.out, formatRecording({ source: opt.source, capturedAt: new Date(t0).toISOString(), records }));
console.log(`wrote ${records.length} records over ${((records.at(-1).t) / 1000).toFixed(0)} s to ${opt.out}`);
