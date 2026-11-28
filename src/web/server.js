// MODE=web: the backend, on Cloud Run. The Condense output app POSTs records to
// /ingest with a bearer token; browsers get them live over Server-Sent Events
// at /stream (a snapshot first, then each new record). No Kafka credentials
// here or in the browser. One instance: state lives in memory.
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';
import { createStore, invalid } from './store.js';

const MAX_BODY = 1 << 20; // 1 MiB
const MAX_RECORDS = 1000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8', // the recorded run
};
const BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const CSP = "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; "
  + "font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (Number(req.headers['content-length']) > MAX_BODY) throw new HttpError(413, 'body too large');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body is not JSON');
  }
}

export function createServer({ token, publicDir, corridorFile = null, maxClients = 200, heartbeatMs = 15_000, store = createStore() }) {
  if (!token || token.length < 32) throw new Error('INGEST_TOKEN must be set, at least 32 characters');
  const digest = (s) => createHash('sha256').update(String(s)).digest();
  const want = digest(`Bearer ${token}`);
  const authorized = (h) => typeof h === 'string' && timingSafeEqual(digest(h), want);
  const root = path.resolve(publicDir);
  const clients = new Set();
  const stats = { received: 0, accepted: 0, duplicates: 0, rejected: 0 };

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) res.write(frame);
  };

  async function ingest(req, res) {
    if (!authorized(req.headers.authorization)) throw new HttpError(401, 'unauthorized');
    const body = await readJson(req);
    if (!body || !Array.isArray(body.records)) throw new HttpError(400, 'expected {records: [...]}');
    if (body.records.length > MAX_RECORDS) throw new HttpError(400, `at most ${MAX_RECORDS} records per request`);
    const out = { accepted: 0, duplicates: 0, rejected: 0 };
    for (const r of body.records) {
      if (invalid(r)) out.rejected++;
      else if (store.apply(r)) {
        out.accepted++;
        broadcast('record', { kind: r.kind, key: r.key ?? null, value: r.value });
      } else out.duplicates++;
    }
    stats.received += body.records.length;
    for (const k of Object.keys(out)) stats[k] += out[k];
    sendJson(res, 200, out);
  }

  function stream(req, res) {
    if (clients.size >= maxClients) throw new HttpError(503, 'too many viewers');
    res.writeHead(200, {
      ...BASE_HEADERS,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 3000\nevent: snapshot\ndata: ${JSON.stringify(store.snapshot())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  }

  async function serveStatic(req, res, pathname) {
    let rel;
    try {
      rel = pathname === '/' ? 'index.html' : pathname === '/sign' ? 'sign.html' : decodeURIComponent(pathname).slice(1);
    } catch {
      throw new HttpError(400, 'bad path');
    }
    const file = path.resolve(root, rel);
    const type = TYPES[path.extname(file)];
    if (!file.startsWith(root + path.sep) || !type) throw new HttpError(404, 'not found');
    let body;
    try {
      body = await readFile(file);
    } catch {
      throw new HttpError(404, 'not found');
    }
    const headers = { ...BASE_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-cache' };
    if (type.startsWith('text/html')) headers['Content-Security-Policy'] = CSP;
    res.writeHead(200, headers);
    res.end(body);
  }

  // The road profile for the screen: chainage, height, zones, tunnels (no coordinates needed).
  let corridorBody = null;
  async function serveCorridor(res) {
    if (!corridorBody) {
      const c = JSON.parse(await readFile(corridorFile, 'utf8'));
      corridorBody = JSON.stringify({
        id: c.id, name: c.name, length_m: c.length_m, drop_m: c.drop_m, zones: c.zones, tunnels: c.tunnels,
        points: c.points.map((p) => ({ c: p.chainage_m, h: p.h_m })),
      });
    }
    res.writeHead(200, { ...BASE_HEADERS, 'Content-Type': 'application/json', 'Cache-Control': 'max-age=300' });
    res.end(corridorBody);
  }

  async function route(req, res) {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/ingest') {
      if (req.method !== 'POST') throw new HttpError(405, 'POST only');
      return ingest(req, res);
    }
    if (pathname === '/stream' && req.method === 'GET') return stream(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'GET only');
    if (pathname === '/corridor.json' && corridorFile) return serveCorridor(res);
    if (pathname === '/health') return sendJson(res, 200, { ok: true, viewers: clients.size, trucks: store.size(), ...stats });
    return serveStatic(req, res, pathname);
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('internal error:', err.message);
      if (res.headersSent) return res.end();
      if (status === 413) res.setHeader('Connection', 'close');
      sendJson(res, status, { error: status === 500 ? 'internal error' : err.message });
    });
  });
  const ping = setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, heartbeatMs);
  ping.unref();
  server.on('close', () => clearInterval(ping));
  return server;
}

export async function run(env = process.env) {
  const server = createServer({
    token: env.INGEST_TOKEN,
    publicDir: fileURLToPath(new URL('../../public', import.meta.url)),
    corridorFile: fileURLToPath(new URL('../../data/corridor.json', import.meta.url)),
  });
  const port = Number(env.PORT ?? 8080);
  server.listen(port, () => console.log(`web listening on :${port}`));
  process.once('SIGTERM', () => {
    server.close();
    server.closeAllConnections();
  });
}
