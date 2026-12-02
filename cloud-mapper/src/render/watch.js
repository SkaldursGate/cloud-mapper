// `cloud-mapper watch`: serves the map viewer on this machine and pushes an update whenever the
// scan's graph or its marks.jsonl changes, so the person following a troubleshooting run sees
// nodes turn as the agent marks them.
//
// Local only, and guarded like a secret: bound to 127.0.0.1, every request needs the random token
// from the printed URL (compared in constant time), and the Host header must name this server, so a
// web page using DNS rebinding cannot read it. Responses are never cached and send no referrer.

import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import { liveHtml } from './html.js';

const HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
};

/**
 * @param {{ files: string[], build: () => string, port?: number, pollMs?: number }} options
 *   files: what to watch (graph.local.json, marks.jsonl); build: the serialized, tokenized and
 *   leak-checked render document, called again after a change
 * @returns {Promise<{ url: string, port: number, token: string, close: () => Promise<void> }>}
 */
export async function startWatch({ files, build, port = 0, pollMs = 1000 }) {
  const token = randomBytes(24).toString('hex');
  const expected = Buffer.from(token);
  const stamp = () => files.map((f) => { try { const s = statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } }).join('|');
  let lastStamp = stamp();
  let cached = null;
  const doc = () => {
    const s = stamp();
    if (!cached || cached.stamp !== s) cached = { stamp: s, body: build() };
    return cached.body;
  };
  const clients = new Set();
  let listening = 0;

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const host = String(req.headers.host ?? '');
    if (host !== `127.0.0.1:${listening}` && host !== `localhost:${listening}`) return deny(res, 421);
    const given = Buffer.from(url.searchParams.get('t') ?? '');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return deny(res, 403);
    if (req.method !== 'GET') return deny(res, 405);

    if (url.pathname === '/') {
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8' });
      return res.end(liveHtml());
    }
    if (url.pathname === '/doc') {
      let body;
      try { body = doc(); } catch (e) {
        res.writeHead(500, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' });
        return res.end(e.code === 'leak-detected' ? 'refused: the leak guard found an untokenized value' : 'could not build the map');
      }
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/json; charset=utf-8' });
      return res.end(body);
    }
    if (url.pathname === '/events') {
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', connection: 'keep-alive' });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return undefined;
    }
    return deny(res, 404);
  });

  const timer = setInterval(() => {
    const s = stamp();
    if (s !== lastStamp) {
      lastStamp = s;
      for (const c of clients) c.write('event: changed\ndata: {}\n\n');
    }
  }, pollMs);
  const heartbeat = setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 15000);
  timer.unref?.();
  heartbeat.unref?.();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  listening = server.address().port;
  return {
    url: `http://127.0.0.1:${listening}/?t=${token}`,
    port: listening,
    token,
    close: () => new Promise((resolve) => {
      clearInterval(timer);
      clearInterval(heartbeat);
      for (const c of clients) c.end();
      server.close(() => resolve());
    }),
  };
}

function deny(res, status) {
  res.writeHead(status, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' });
  res.end(String(status));
}
