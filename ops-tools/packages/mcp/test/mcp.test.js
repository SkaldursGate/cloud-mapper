import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { configure } from '../src/server.js';
import { fileGuard, hostGuard } from '../src/guards.js';
import { createPack } from '@ops-tools/evidence-pack';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'ops-tools-mcp.js');
const PODS = join(HERE, '..', '..', 'kube-slim', 'test', 'fixtures', 'pod-list.json');

const ROOT = mkdtempSync(join(tmpdir(), 'ops-mcp-'));
mkdirSync(join(ROOT, 'run'));
writeFileSync(join(ROOT, 'run', 'app.log'), [
  '2026-11-26T10:00:03Z ERROR upstream 198.51.100.7:8443 timed out after 30000ms',
  '2026-11-26T10:00:04Z ERROR upstream 198.51.100.9:8443 timed out after 30000ms',
  '2026-11-26T10:00:05Z INFO request served in 12ms',
].join('\n'));
copyFileSync(PODS, join(ROOT, 'run', 'pods.json'));
writeFileSync(join(ROOT, 'run', 'verdict.txt'), 'Done.\n```json\n{"verdict":"needs-more","confidence":0.4,"secret":"hunter2"}\n```');
writeFileSync(join(ROOT, 'run', 'big.json'), JSON.stringify({ value: Array.from({ length: 100 }, (_, i) => ({ id: i, state: i % 2 ? 'on' : 'off' })) }));
writeFileSync(join(ROOT, 'run', 'reduce.json'), JSON.stringify({ tables: [{ columns: [{ name: 'Count' }, { name: 'Pattern' }, { name: 'Representative' }], rows: [[40, 'disk * full', 'disk sda full']] }] }));
writeFileSync(join(ROOT, 'run', 'pack.tar.gz'), createPack({ root: ROOT, paths: ['run/app.log'], createdAt: new Date('2026-11-26T00:00:00Z') }).archive);
writeFileSync(join(ROOT, 'run', 'dictionary.json'), JSON.stringify({ '198.51.100.7': 'PIP_BACKEND', '198.51.100.9': 'PIP_BACKEND' }));
writeFileSync(join(ROOT, 'run', 'token.json'), JSON.stringify({ key: '05'.repeat(32), runId: 'run-1' }));
const SCRUB = ['--dictionary', join(ROOT, 'run', 'dictionary.json'), '--token', join(ROOT, 'run', 'token.json')];
const OUTSIDE = mkdtempSync(join(tmpdir(), 'ops-mcp-outside-'));
writeFileSync(join(OUTSIDE, 'secret.log'), 'ERROR secret');

let http;
before(async () => {
  http = createServer((req, res) => { res.writeHead(204); res.end(); });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
});
after(() => http.close());

async function connect(args) {
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, ...args], stderr: 'pipe' });
  await client.connect(transport);
  return client;
}
const text = (r) => r.content.map((c) => c.text).join('');

test('configure refuses unsafe or incomplete setups', () => {
  assert.throws(() => configure([]), /--tools is required/);
  assert.throws(() => configure(['--tools', 'nope']), /unknown tools: nope/);
  assert.throws(() => configure(['--tools', 'log_group', '--root', ROOT]), /real values.*--allow-real-values/);
  assert.throws(() => configure(['--tools', 'json_assert']), /json_assert needs --root/);
  assert.throws(() => configure(['--tools', 'log_group', '--root', ROOT, '--allow-real-values']), /needs --dictionary and --token/);
  assert.throws(() => configure(['--tools', 'net_probe', '--allow-real-values', ...SCRUB]), /net_probe needs --allow-hosts/);
  assert.throws(() => configure(['--tools', 'net_probe', '--allow-real-values', '--allow-hosts', 'bad host!', ...SCRUB]), /not a host pattern/);
  assert.deepEqual(configure(['--tools', 'json_assert,evidence_verify', '--root', ROOT]).names, ['json_assert', 'evidence_verify']);
});

test('fileGuard keeps reads inside the root', (t) => {
  const resolve = fileGuard(ROOT);
  assert.equal(resolve('run/app.log').display, 'run/app.log');
  assert.throws(() => resolve('../x'), /outside|no such/);
  assert.throws(() => resolve(join(OUTSIDE, 'secret.log')), /relative/);
  assert.throws(() => resolve('run'), /not a file/);
  try {
    symlinkSync(join(OUTSIDE, 'secret.log'), join(ROOT, 'run', 'link.log'));
  } catch {
    t.skip('cannot create symbolic links here');
    return;
  }
  assert.throws(() => resolve('run/link.log'), /outside/);
});

test('hostGuard matches names, subdomains and IPv4 ranges', () => {
  const allowed = hostGuard(['api.example.test', '*.internal.example', '10.0.0.0/8', '192.0.2.7']);
  assert.equal(allowed('api.example.test'), true);
  assert.equal(allowed('API.example.test.'), true);
  assert.equal(allowed('evil-api.example.test'), false);
  assert.equal(allowed('db.internal.example'), true);
  assert.equal(allowed('internal.example'), false);
  assert.equal(allowed('notinternal.example'), false);
  assert.equal(allowed('10.200.3.4'), true);
  assert.equal(allowed('11.0.0.1'), false);
  assert.equal(allowed('192.0.2.7'), true);
});

test('value-free server: lists only its tools, answers over stdio', async () => {
  const client = await connect(['--tools', 'json_assert,evidence_verify', '--root', ROOT]);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['json_assert', 'evidence_verify']);
    assert.equal(tools[0].annotations.readOnlyHint, true);

    const verdict = await client.callTool({ name: 'json_assert', arguments: { path: 'run/verdict.txt', extract: true, schema: { type: 'object', additionalProperties: false, properties: { verdict: { enum: ['root-cause-found', 'needs-more'] }, confidence: { type: 'number' } } } } });
    const body = JSON.parse(text(verdict));
    assert.equal(body.ok, false);
    assert.equal(body.errors[0].rule, 'additionalProperties');
    assert.doesNotMatch(text(verdict), /hunter2/);

    const verified = JSON.parse(text(await client.callTool({ name: 'evidence_verify', arguments: { path: 'run/pack.tar.gz' } })));
    assert.equal(verified.ok, true);

    const escape = await client.callTool({ name: 'json_assert', arguments: { path: '../../etc/passwd', schema: {} } });
    assert.equal(escape.isError, true);
    const badArgs = await client.callTool({ name: 'json_assert', arguments: { path: 'run/verdict.txt', bogus: 1 } });
    assert.equal(badArgs.isError, true);
    assert.match(text(badArgs), /invalid arguments/);
    const notExposed = await client.callTool({ name: 'log_group', arguments: { path: 'run/app.log' } });
    assert.equal(notExposed.isError, true);
  } finally {
    await client.close();
  }
});

test('real-value tools when allowed: logs, kubectl, json shape, log query fixture, probes', async () => {
  const client = await connect([
    '--tools', 'log_group,kube_slim,json_shape,log_query,net_probe', '--root', ROOT, '--allow-real-values',
    '--allow-hosts', '127.0.0.1', '--log-fixture', join(ROOT, 'run', 'reduce.json'), ...SCRUB,
  ]);
  try {
    const logs = text(await client.callTool({ name: 'log_group', arguments: { path: 'run/app.log' } }));
    assert.match(logs, /^3 records in 2 groups/);
    assert.match(logs, /2× ERROR ERROR upstream <IP> timed out after <NUM>/);
    assert.doesNotMatch(logs, /198\.51\.100/);

    const pods = text(await client.callTool({ name: 'kube_slim', arguments: { path: 'run/pods.json' } }));
    assert.match(pods, /CrashLoopBackOff/);
    assert.doesNotMatch(pods, /managedFields|aHVudGVy/);

    const shaped = text(await client.callTool({ name: 'json_shape', arguments: { path: 'run/big.json' } }));
    assert.match(shaped, /100 records at \$\.value/);

    const patterns = text(await client.callTool({ name: 'log_query', arguments: { query: 'AppTraces', since: '6h' } }));
    assert.match(patterns, /40× - disk \* full/);

    const port = http.address().port;
    const probe = JSON.parse(text(await client.callTool({ name: 'net_probe', arguments: { targets: [`http://127.0.0.1:${port}/`] } })));
    assert.equal(probe.summary.ok, 1);
    const refused = await client.callTool({ name: 'net_probe', arguments: { targets: [`http://127.0.0.1:${port}/`, 'https://example.com/'] } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /target 2 not in the hosts/);
  } finally {
    await client.close();
  }
});

test('runs under the relay sandbox (node --permission, reads granted to the install and the root only)', async () => {
  const install = join(HERE, '..', '..', '..');
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--permission', `--allow-fs-read=${install}`, `--allow-fs-read=${ROOT}`, BIN, '--tools', 'json_shape,json_assert', '--root', ROOT, '--allow-real-values', ...SCRUB],
    stderr: 'pipe',
  });
  await client.connect(transport);
  try {
    assert.match(text(await client.callTool({ name: 'json_shape', arguments: { path: 'run/big.json' } })), /100 records/);
    const ok = JSON.parse(text(await client.callTool({ name: 'json_assert', arguments: { path: 'run/big.json', schema: { type: 'object', required: ['value'] } } })));
    assert.equal(ok.ok, true);
  } finally {
    await client.close();
  }
});

test('with --dictionary and --token, real-value output is tokenized like a scan; tokens work in arguments', async () => {
  const mapping = join(ROOT, 'run', 'mapping.json');
  assert.throws(() => configure(['--tools', 'json_assert', '--root', ROOT, '--dictionary', join(ROOT, 'run', 'dictionary.json')]), /go together/);
  const client = await connect([
    '--tools', 'log_group,kube_slim,net_probe', '--root', ROOT, '--allow-real-values', '--allow-hosts', '127.0.0.1',
    '--dictionary', join(ROOT, 'run', 'dictionary.json'), '--token', join(ROOT, 'run', 'token.json'), '--mapping', mapping,
  ]);
  try {
    // Dictionary values get the map's labels.
    const logs = text(await client.callTool({ name: 'log_group', arguments: { path: 'run/app.log' } }));
    assert.doesNotMatch(logs, /198\.51\.100/);
    assert.match(logs, /\[PIP_BACKEND_[0-9a-f]{8}\]/);
    const saved = JSON.parse(readFileSync(mapping, 'utf8'));
    assert.ok(Object.values(saved).includes('198.51.100.7'));

    // Values nobody put in the dictionary are found by shape: pod and node IPs, the pod's GUID.
    const pods = text(await client.callTool({ name: 'kube_slim', arguments: { path: 'run/pods.json' } }));
    assert.match(pods, /CrashLoopBackOff/);
    assert.match(pods, /podIP: "?\[IPV4_[0-9a-f]{8}\]/);
    assert.doesNotMatch(pods, /10\.244\.1\.15|00000000-0000-4000-8000-000000000001/);

    // A token from an earlier result works as an argument; the allowlist judges the real host.
    const port = http.address().port;
    const first = text(await client.callTool({ name: 'net_probe', arguments: { targets: [`http://127.0.0.1:${port}/`] } }));
    const token = /\[IPV4_[0-9a-f]{8}\]/.exec(first)[0];
    assert.doesNotMatch(first, /"address":"127\.0\.0\.1"/);
    const again = JSON.parse(text(await client.callTool({ name: 'net_probe', arguments: { targets: [`http://${token}:${port}/`] } })));
    assert.equal(again.summary.ok, 1);
  } finally {
    await client.close();
  }
});
