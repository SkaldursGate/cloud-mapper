import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.js';
import { FIXTURES } from './helpers.js';

function capture() {
  const out = { text: '', write(s) { this.text += s; } };
  const err = { text: '', write(s) { this.text += s; } };
  return { stdout: out, stderr: err };
}

const ENV = join(FIXTURES, 'env-demo.json');
const ROWS = join(FIXTURES, 'azure-demo.json');
const K8S = join(FIXTURES, 'k8s-demo.json');

test('usage errors exit 2', async () => {
  const io = capture();
  assert.equal(await main(['scan'], io), 2);
  assert.equal(await main(['scan', '--env', ENV, '--tokenize', 'maybe'], io), 2);
  assert.equal(await main(['nope', '--env', ENV], io), 2);
});

test('scan writes the local graph and the dictionary, and prints the view', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    const io = capture();
    assert.equal(await main(['scan', '--env', ENV, '--fixture', ROWS, '--out', dir, '--tokenize', 'self'], io), 0);
    assert.match(io.stdout.text, /^Environment: demo/);
    assert.match(io.stderr.text, /26 nodes \(\d+ shown\), 28 edges, 1 unmatched/);
    const dict = JSON.parse(readFileSync(join(dir, 'dictionary.json'), 'utf8'));
    assert.equal(dict['agw-demo-prod'], 'NAME_GATEWAY');
    const mapping = JSON.parse(readFileSync(join(dir, 'mapping.json'), 'utf8'));
    assert.ok(Object.values(mapping).includes('agw-demo-prod'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scan reads Kubernetes objects from --k8s-fixture and reports types it left out', async () => {
  const io = capture();
  assert.equal(await main(['scan', '--env', ENV, '--fixture', ROWS, '--k8s-fixture', K8S, '--tokenize', 'self'], io), 0);
  assert.match(io.stderr.text, /40 nodes \(\d+ shown\), 49 edges, 1 unmatched/);
  assert.match(io.stdout.text, /Left out, type not mapped yet: core\/configmap x1, core\/secret x1/);
});

test('without --tokenize, stdout is tokenized: real values reach it only in relay mode, by name', async () => {
  const io = capture();
  assert.equal(await main(['scan', '--env', ENV, '--fixture', ROWS, '--k8s-fixture', K8S, '--view', 'all'], io), 0);
  assert.match(io.stdout.text, /\[NAME_GATEWAY_[0-9a-f]{8,}\]/);
  for (const v of ['agw-demo-prod', '10.20.4.10', 'demo-bank', '00000000-0000-0000-0000-00000000aaaa', 'idp-runtime']) {
    assert.ok(!io.stdout.text.includes(v), `leaked a ${v.length}-char value`);
  }
  const relay = capture();
  assert.equal(await main(['scan', '--env', ENV, '--fixture', ROWS, '--tokenize', 'relay'], relay), 0);
  assert.ok(relay.stdout.text.includes('agw-demo-prod'));
});

test('an unreadable env file is reported by name, without quoting its content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    const bad = join(dir, 'env.json');
    writeFileSync(bad, '{ "subscription": "00000000-aaaa-bbbb" ');
    const io = capture();
    assert.equal(await main(['scan', '--env', bad, '--fixture', ROWS], io), 1);
    assert.doesNotMatch(io.stderr.text, /aaaa-bbbb/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
