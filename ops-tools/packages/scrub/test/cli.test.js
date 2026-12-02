import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../cli/cli.js';

function dir() {
  const d = mkdtempSync(join(tmpdir(), 'scrub-'));
  writeFileSync(join(d, 'dictionary.json'), JSON.stringify({ 'agw-demo-prod.example': 'HOST_GATEWAY', 'kv-demo': 'NAME_SECRET_STORE', '10.20.4.10': 'PIP_PRIVATE_IP' }));
  writeFileSync(join(d, 'token.json'), JSON.stringify({ key: '05'.repeat(32), runId: 'run-1' }));
  return d;
}
async function run(args, stdin = '') {
  let out = '';
  let err = '';
  const code = await main(args, { stdin, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err };
}

test('tokenize, then restore gives the original text back', async () => {
  const d = dir();
  const text = 'GET https://agw-demo-prod.example/health from 10.20.4.10 failed: kv-demo timeout\n';
  const t = await run(['--dictionary', join(d, 'dictionary.json'), '--token', join(d, 'token.json'), '--mapping', join(d, 'mapping.json')], text);
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, /agw-demo|10\.20\.4\.10|kv-demo/);
  assert.match(t.out, /\[HOST_GATEWAY_[0-9a-f]{8}\]/);
  if (process.platform !== 'win32') assert.equal(statSync(join(d, 'mapping.json')).mode & 0o777, 0o600);

  // Same key, run id and dictionary: the same tokens on a second call.
  const again = await run(['--dictionary', join(d, 'dictionary.json'), '--token', join(d, 'token.json'), '--mapping', join(d, 'mapping.json')], text);
  assert.equal(again.out, t.out);

  const r = await run(['restore', '--mapping', join(d, 'mapping.json')], t.out);
  assert.equal(r.out, text);
  const partial = await run(['restore', '--mapping', join(d, 'mapping.json')], '[HOST_GATEWAY_deadbeef] down');
  assert.match(partial.err, /1 token\(s\) not in the mapping/);
});

test('a value missing from the dictionary is refused with exit 3 and nothing on stdout', async () => {
  const d = dir();
  const t = await run(['--dictionary', join(d, 'dictionary.json'), '--token', join(d, 'token.json')], 'client 198.51.100.23 rejected, user ann@example.test\n');
  assert.equal(t.code, 3);
  assert.equal(t.out, '');
  assert.match(t.err, /1 ipv4 pattern match\(es\); 1 email/);
  assert.doesNotMatch(t.err, /198\.51|ann@/);
});

test('check reports labels and counts; new-token writes a key', async () => {
  const d = dir();
  const c = await run(['check', '--dictionary', join(d, 'dictionary.json')], 'kv-demo and 00000000-0000-4000-8000-000000000001');
  assert.equal(c.code, 3);
  assert.deepEqual(JSON.parse(c.out), { ok: false, leakedLabels: ['NAME_SECRET_STORE'], patterns: { guid: 1 } });
  assert.equal((await run(['check'], 'nothing to see')).code, 0);

  const tok = join(d, 'new.json');
  assert.equal((await run(['new-token', '--out', tok, '--run-id', 'r2'])).code, 0);
  assert.match(JSON.parse(readFileSync(tok, 'utf8')).key, /^[0-9a-f]{64}$/);
  assert.equal((await run(['new-token', '--out', tok])).code, 1, 'refuses to replace a run key');
});

test('usage and bad files', async () => {
  const d = dir();
  assert.equal((await run([], 'x')).code, 2);
  assert.equal((await run(['restore'], 'x')).code, 2);
  assert.equal((await run(['bogus'])).code, 2);
  writeFileSync(join(d, 'bad-token.json'), JSON.stringify({ key: 'short', runId: '' }));
  const bad = await run(['--token', join(d, 'bad-token.json')], 'x');
  assert.equal(bad.code, 1);
  assert.match(bad.err, /64-character/);
});

test('--detect tokenizes values nobody put in the dictionary; --allow-patterns keeps some', async () => {
  const d = dir();
  const log = 'client 198.51.100.23 rejected, user ann@example.test, upstream api.vendor-demo.com\n';
  const t = await run(['--dictionary', join(d, 'dictionary.json'), '--token', join(d, 'token.json'), '--detect', '--mapping', join(d, 'm.json')], log);
  assert.equal(t.code, 0, t.err);
  assert.doesNotMatch(t.out, /198\.51|ann@|vendor-demo/);
  assert.match(t.out, /\[IPV4_[0-9a-f]{8}\].*\[EMAIL_[0-9a-f]{8}\].*\[HOST_[0-9a-f]{8}\]/);
  assert.equal((await run(['restore', '--mapping', join(d, 'm.json')], t.out)).out, log);

  writeFileSync(join(d, 'allow.txt'), String.raw`^api\.vendor-demo\.com$`);
  const kept = await run(['--token', join(d, 'token.json'), '--detect', '--allow-patterns', join(d, 'allow.txt')], log);
  assert.match(kept.out, /upstream api\.vendor-demo\.com/);
  assert.equal((await run(['--token', join(d, 'token.json'), '--allow-patterns', join(d, 'allow.txt')], log)).code, 2);
});
