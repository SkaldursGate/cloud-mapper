import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { writeTar, readTar } from '../src/tar.js';
import { createPack, verifyPack } from '../src/pack.js';
import { makeMain } from '../src/cli.js';

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'evidence-'));
  mkdirSync(join(root, 'run', 'logs'), { recursive: true });
  writeFileSync(join(root, 'run', 'map.json'), '{"nodes":3}\n');
  writeFileSync(join(root, 'run', 'logs', 'app.log'), 'line 1\nline 2\n');
  writeFileSync(join(root, 'report.md'), '# Report\n');
  return root;
}
const AT = new Date('2026-11-26T12:00:00Z');

test('tar round-trips, including long paths', () => {
  const long = `${'d'.repeat(60)}/${'e'.repeat(60)}/file.txt`;
  const entries = readTar(writeTar([{ path: 'a.txt', data: Buffer.from('hi') }, { path: long, data: Buffer.alloc(1000, 1) }], 0));
  assert.deepEqual(entries.map((e) => [e.path, e.data.length]), [['a.txt', 2], [long, 1000]]);
});

test('system tar can list what we write', (t) => {
  let listing;
  const root = workspace();
  const out = join(root, 'pack.tar.gz');
  writeFileSync(out, createPack({ root, paths: ['run', 'report.md'], createdAt: AT }).archive);
  try {
    listing = execFileSync('tar', ['-tzf', 'pack.tar.gz'], { cwd: root, encoding: 'utf8' });
  } catch {
    t.skip('no tar on PATH');
    return;
  }
  assert.deepEqual(listing.trim().split(/\r?\n/), ['manifest.json', 'report.md', 'run/logs/app.log', 'run/map.json']);
});

test('create writes a manifest with hashes; verify passes on an intact pack', () => {
  const root = workspace();
  const { archive, manifest } = createPack({ root, paths: ['run', 'report.md'], note: 'INC-1 evidence', createdAt: AT });
  assert.deepEqual(manifest.files.map((f) => f.path), ['report.md', 'run/logs/app.log', 'run/map.json']);
  assert.equal(manifest.files[0].sha256.length, 64);
  const v = verifyPack(archive);
  assert.equal(v.ok, true);
  assert.equal(v.files, 3);
  assert.equal(v.note, 'INC-1 evidence');
  // Deterministic: same inputs, same bytes.
  assert.equal(createPack({ root, paths: ['run', 'report.md'], note: 'INC-1 evidence', createdAt: AT }).archive.equals(archive), true);
});

test('verify catches a changed, missing or extra file', () => {
  const root = workspace();
  const { archive } = createPack({ root, paths: ['run'], createdAt: AT });
  const entries = readTar(gunzipSync(archive));
  const tamper = (fn) => verifyPack(gzipSync(writeTar(fn(entries.map((e) => ({ path: e.path, data: Buffer.from(e.data) }))), 0)));
  assert.deepEqual(tamper((es) => es.map((e) => (e.path === 'run/map.json' ? { ...e, data: Buffer.from('{"nodes":4}\n') } : e))).problems, [{ path: 'run/map.json', problem: 'hash differs' }]);
  assert.deepEqual(tamper((es) => es.filter((e) => e.path !== 'run/map.json')).problems, [{ path: 'run/map.json', problem: 'listed but missing' }]);
  assert.deepEqual(tamper((es) => [...es, { path: 'x', data: Buffer.from('x') }]).problems, [{ path: 'x', problem: 'not in manifest' }]);
  assert.equal(verifyPack(Buffer.from('not gzip')).ok, false);
});

test('paths outside root and symbolic links are refused', (t) => {
  const root = workspace();
  assert.throws(() => createPack({ root, paths: ['../'], createdAt: AT }), /inside --root/);
  try {
    symlinkSync(join(root, 'report.md'), join(root, 'run', 'link.md'));
  } catch {
    t.skip('cannot create symbolic links here');
    return;
  }
  assert.throws(() => createPack({ root, paths: ['run'], createdAt: AT }), /symbolic link/);
});

test('cli create and verify', async () => {
  const root = workspace();
  const main = makeMain({ now: () => AT });
  const out = join(root, 'bundle.tar.gz');
  let text = '';
  const io = { stdout: { write: (s) => { text += s; } }, stderr: { write: () => {} } };
  assert.equal(await main(['create', '--out', out, '--root', root, 'run'], io), 0);
  assert.equal(JSON.parse(text).files, 2);
  assert.equal(await main(['create', '--out', out, '--root', root, 'run'], io), 1);
  text = '';
  assert.equal(await main(['verify', out], io), 0);
  assert.equal(JSON.parse(text).ok, true);
  const bytes = readFileSync(out);
  bytes[bytes.length - 20] ^= 0xff;
  writeFileSync(out, bytes);
  assert.equal(await main(['verify', out], io), 4);
  assert.equal(await main(['pack'], io), 2);
});
