import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { probe, parseTarget } from '../src/probe.js';
import { ipScope } from '../src/ip.js';
import { main } from '../src/cli.js';

// A self-signed certificate for localhost and 127.0.0.1, made for these tests only.
const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const key = readFileSync(join(FIX, 'localhost.key'));
const cert = readFileSync(join(FIX, 'localhost.crt'));
const CA = join(FIX, 'localhost.crt');

let http; let https; let closedPort;
const port = (s) => s.address().port;
const localLookup = async () => [{ address: '127.0.0.1', family: 4 }];
const base = { timeoutMs: 2000, lookup: localLookup };

before(async () => {
  http = createHttpServer((req, res) => { res.writeHead(req.url === '/missing' ? 404 : 200, { server: 'test' }); res.end('body'); });
  https = createHttpsServer({ key, cert }, (req, res) => { res.writeHead(301, { location: '/next' }); res.end(); });
  await Promise.all([new Promise((r) => http.listen(0, '127.0.0.1', r)), new Promise((r) => https.listen(0, '127.0.0.1', r))]);
  const tmp = createTcpServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  closedPort = port(tmp);
  await new Promise((r) => tmp.close(r));
});
after(() => { http.close(); https.close(); });

test('parseTarget reads scheme, host, port and path', () => {
  assert.deepEqual(parseTarget('https://example.test/health?x=1'), { scheme: 'https', host: 'example.test', port: 443, path: '/health?x=1', steps: ['dns', 'tcp', 'tls', 'http'] });
  assert.equal(parseTarget('tcp://db.test:5432').port, 5432);
  assert.match(parseTarget('tcp://db.test').error, /needs a port/);
  assert.match(parseTarget('ftp://x').error, /unsupported/);
  assert.match(parseTarget('not a url').error, /not a URL/);
});

test('ipScope classifies addresses', () => {
  assert.equal(ipScope('10.1.2.3'), 'private');
  assert.equal(ipScope('172.20.0.1'), 'private');
  assert.equal(ipScope('203.0.113.5'), 'public');
  assert.equal(ipScope('127.0.0.1'), 'loopback');
  assert.equal(ipScope('fd00::1'), 'private');
  assert.equal(ipScope('::ffff:192.168.1.1'), 'private');
});

test('http target: every step ok, headers trimmed to the useful few', async () => {
  const r = await probe(`http://app.test:${port(http)}/`, base);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.checks), ['dns', 'tcp', 'http']);
  assert.equal(r.checks.dns.addresses[0].scope, 'loopback');
  assert.equal(r.checks.http.status, 200);
  assert.equal(r.checks.http.headers.server, 'test');
  assert.equal(r.checks.http.headers.date, undefined);
});

test('http status at or above 400 fails unless expected', async () => {
  const r = await probe(`http://app.test:${port(http)}/missing`, base);
  assert.equal(r.ok, false);
  assert.equal(r.failedAt, 'http');
  const ok = await probe(`http://app.test:${port(http)}/missing`, { ...base, expectStatus: [404] });
  assert.equal(ok.ok, true);
});

test('refused port stops at tcp and skips the rest', async () => {
  const r = await probe(`https://app.test:${closedPort}/`, base);
  assert.equal(r.failedAt, 'tcp');
  assert.equal(r.checks.tcp.error, 'ECONNREFUSED');
  assert.deepEqual(r.checks.tls, { skipped: 'tcp failed' });
  assert.deepEqual(r.checks.http, { skipped: 'tcp failed' });
});

test('dns failure is reported by code', async () => {
  const r = await probe('dns://nothing.invalid', { ...base, lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } });
  assert.equal(r.ok, false);
  assert.equal(r.checks.dns.error, 'ENOTFOUND');
});

test('untrusted certificate is a finding with the chain, not a dead end', async () => {
  const r = await probe(`https://localhost:${port(https)}/`, base);
  assert.equal(r.failedAt, 'tls');
  assert.equal(r.checks.tls.trusted, false);
  assert.equal(r.checks.tls.nameMatches, true);
  assert.equal(r.checks.tls.chain[0].subject, 'localhost');
  assert.ok(r.checks.tls.chain[0].daysLeft > 300);
  assert.deepEqual(r.checks.tls.chain[0].sans, ['localhost', '127.0.0.1']);
});

test('with the CA trusted, https passes and a redirect is reported', async () => {
  const r = await probe(`https://localhost:${port(https)}/`, { ...base, ca: [cert.toString()] });
  assert.equal(r.ok, true, JSON.stringify(r.checks.tls));
  assert.equal(r.checks.http.status, 301);
  assert.equal(r.checks.http.headers.location, '/next');
});

test('wrong server name fails the name check', async () => {
  const r = await probe(`https://localhost:${port(https)}/`, { ...base, ca: [cert.toString()], sni: 'other.test' });
  assert.equal(r.checks.tls.nameMatches, false);
  assert.equal(r.ok, false);
});

test('--resolve overrides DNS', async () => {
  const r = await probe(`http://private.test:${port(http)}/`, { ...base, lookup: async () => { throw new Error('should not resolve'); }, resolve: new Map([['private.test', '127.0.0.1']]) });
  assert.equal(r.ok, true);
  assert.equal(r.checks.dns.via, 'override');
});

test('cli exits 4 when a target fails and 0 when all pass', async () => {
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  const failing = await main([`tcp://127.0.0.1:${closedPort}`, `tcp://127.0.0.1:${port(http)}`], io);
  assert.equal(failing, 4);
  const doc = JSON.parse(out);
  assert.deepEqual(doc.summary, { total: 2, ok: 1, failed: 1 });
  out = '';
  assert.equal(await main([`https://127.0.0.1:${port(https)}/`, '--ca', CA, '--sni', 'localhost'], io), 0, out);
  assert.equal(await main([], io), 2);
  assert.equal(await main(['x', '--method', 'POST'], io), 2);
});
