import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { buildGraph, renderMap } from '../src/scan.js';
import { parseMarkLines, resolveMarks } from '../src/output/marks.js';
import { factsFor } from '../src/output/facts.js';
import { startWatch } from '../src/render/watch.js';
import { main } from '../src/cli.js';
import { FIXTURES, readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;
const KEY = Buffer.alloc(32, 3);
const REAL = ['agw-demo-prod', 'kubernetes-internal', 'idp-runtime', '10.20.4.10', 'demo-bank', 'kv-demo-mgmt', 'aaaaaaaa-bbbb'];
const demo = () => buildGraph(env, { azureRows, k8sItems });
const nodeByName = (graph, name) => [...graph.nodes.values()].find((n) => n.name === name);
const capture = () => ({ stdout: { t: '', write(s) { this.t += s; } }, stderr: { t: '', write(s) { this.t += s; } } });

test('MARK lines: node and edge, quoted refs, reasons; anything else is ignored or counted as malformed', () => {
  const { marks, malformed } = parseMarkLines([
    'The gateway cannot reach its backend.',
    'MARK node=agw-demo-prod state=broken reason="backend health 0/2: \\"probe\\" fails"',
    '  MARK node="deployment/demo-idp/idp-runtime" state=suspect',
    'MARK edge=agw-demo-prod->kubernetes-internal state=suspect reason="port 8443"',
    'MARK node=x state=on-fire',
    'MARK node=x',
    `MARK node=x state=ok reason="${'a'.repeat(400)}"`,
  ].join('\n'));
  assert.equal(malformed, 2);
  assert.deepEqual(marks[0], { target: 'node', ref: 'agw-demo-prod', state: 'broken', reason: 'backend health 0/2: "probe" fails' });
  assert.deepEqual(marks[1], { target: 'node', ref: 'deployment/demo-idp/idp-runtime', state: 'suspect' });
  assert.equal(marks[2].ref, 'agw-demo-prod->kubernetes-internal');
  assert.equal(marks[3].reason.length, 300, 'reasons are capped');
});

test('marks resolve to nodes and edges in the graph; one that names nothing is counted, never kept', () => {
  const { graph } = demo();
  const { marks } = parseMarkLines([
    'MARK node=agw-demo-prod state=broken',
    'MARK edge=agw-demo-prod->kubernetes-internal state=suspect',
    'MARK edge=kubernetes-internal->agw-demo-prod state=ok', // no edge that way round
    'MARK node=no-such-node state=ok',
  ].join('\n'));
  const { resolved, unmatched } = resolveMarks(graph, marks, { at: '2026-11-27T10:00:00.000Z', step: 'analyst 1' });
  assert.equal(unmatched, 2);
  assert.deepEqual(resolved[0], { node: nodeByName(graph, 'agw-demo-prod').id, at: '2026-11-27T10:00:00.000Z', step: 'analyst 1', state: 'broken' });
  assert.deepEqual(resolved[1].edge, { from: nodeByName(graph, 'agw-demo-prod').id, to: nodeByName(graph, 'kubernetes-internal').id });
});

test('facts are what the scan saw, from safe attributes only', () => {
  const { graph } = demo();
  const runtime = [...graph.nodes.values()].find((n) => n.key === 'deployment/demo-idp/idp-runtime');
  const facts = factsFor(runtime);
  assert.ok(facts.some((f) => f.level === 'warn' && f.text === 'ready 1/2'));
  assert.ok(facts.some((f) => f.level === 'error' && f.text === 'waiting: CrashLoopBackOff x1'));
  assert.ok(facts.some((f) => f.level === 'error' && f.text.startsWith('Available=False')));
  assert.deepEqual(factsFor(nodeByName(graph, 'kv-demo-mgmt')), [], 'a healthy vault has no facts');
});

test('the render document keeps the scan\'s facts and the agent\'s findings apart, with path depths for layout', () => {
  const { graph, meta } = demo();
  const marks = [{ node: nodeByName(graph, 'agw-demo-prod').id, at: 't', state: 'broken', reason: 'probe fails' }];
  const { doc } = renderMap(graph, meta, { format: 'json', marks, tokenize: 'relay' });
  const agw = doc.nodes.find((n) => n.key === 'agw-demo-prod');
  assert.deepEqual(agw.marks, [{ at: 't', state: 'broken', reason: 'probe fails' }]);
  assert.ok(Array.isArray(agw.facts));
  assert.equal(doc.nodes.find((n) => n.key === 'Cloudflare').pathDepth, 0, 'the declared CDN is the entry point');
  assert.ok(doc.nodes.find((n) => n.key === 'Cloudflare').entry);
  assert.ok(agw.pathDepth > 0 && agw.inView);
  assert.equal(doc.format, 'cloud-mapper-render/1');
  assert.ok(doc.edges.find((e) => e.from === 'agw-demo-prod' && e.to === 'kubernetes-internal').flow);
});

test('a tokenized map shows no real value in any format, and a reason is tokenized too', () => {
  const { graph, meta } = demo();
  const marks = [{ node: nodeByName(graph, 'agw-demo-prod').id, at: 't', state: 'broken', reason: 'cannot reach 10.20.4.10 on kubernetes-internal' }];
  for (const format of ['html', 'json', 'mermaid']) {
    const { output } = renderMap(graph, meta, { format, marks, tokenize: 'self', runKey: KEY, runId: 'r' });
    for (const v of REAL) assert.ok(!output.includes(v), `${format} leaked ${v}`);
    assert.match(output, /\[NAME_GATEWAY_[0-9a-f]{8}\]/, format);
  }
  const json = JSON.parse(renderMap(graph, meta, { format: 'json', marks, tokenize: 'self', runKey: KEY, runId: 'r' }).output);
  assert.match(json.nodes.find((n) => n.marks.length).marks[0].reason, /^cannot reach \[IP_LOAD_BALANCER_[0-9a-f]{8}\] on \[NAME_LOAD_BALANCER_[0-9a-f]{8}\]$/);
  const mermaid = renderMap(graph, meta, { format: 'mermaid', marks, tokenize: 'self', runKey: KEY, runId: 'r' }).output;
  assert.match(mermaid, /^flowchart LR\n/);
  assert.match(mermaid, /class n\d+ broken/);
});

test('cli: mark reads the planner\'s tokens, render draws them; nothing real reaches stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    const scan = capture();
    assert.equal(await main(['scan', '--env', join(FIXTURES, 'env-demo.json'), '--fixture', join(FIXTURES, 'azure-demo.json'),
      '--k8s-fixture', join(FIXTURES, 'k8s-demo.json'), '--out', dir], scan), 0);
    const agwToken = scan.stdout.t.match(/^ {2}(\[NAME_GATEWAY_[0-9a-f]{8}\]) {2}gateway {2}microsoft\.network\/applicationgateways$/m)[1];
    const lbToken = scan.stdout.t.match(/^ {2}(\[NAME_LOAD_BALANCER_[0-9a-f]{8}\]) {2}load-balancer/m)[1];
    const answer = join(dir, 'answer.txt');
    writeFileSync(answer, [
      'Looking at the gateway first.',
      `MARK node=${agwToken} state=broken reason="${lbToken} answers no probe"`,
      `MARK edge=${agwToken}->${lbToken} state=suspect`,
      'MARK node=[NAME_GATEWAY_00000000] state=ok',
    ].join('\n'));
    const marked = capture();
    assert.equal(await main(['mark', '--from', dir, '--requests', answer, '--step', 'analyst 1', '--now', '2026-11-27T10:00:00Z'], marked), 0);
    assert.equal(marked.stdout.t, 'MARK: 2 recorded, 1 matched nothing, 0 malformed\n');
    const stored = readFileSync(join(dir, 'marks.jsonl'), 'utf8');
    assert.match(stored, /"reason":"kubernetes-internal answers no probe"/, 'marks.jsonl holds the restored value (local only)');

    const rendered = capture();
    assert.equal(await main(['render', '--from', dir, '--format', 'json'], rendered), 0);
    for (const v of REAL) assert.ok(!rendered.stdout.t.includes(v), `render leaked ${v}`);
    const doc = JSON.parse(rendered.stdout.t);
    const agw = doc.nodes.find((n) => n.key === agwToken);
    assert.deepEqual(agw.marks, [{ at: '2026-11-27T10:00:00.000Z', step: 'analyst 1', state: 'broken', reason: `${lbToken} answers no probe` }],
      'the same tokens the planner saw');
    assert.equal(doc.edges.find((e) => e.from === agwToken && e.to === lbToken).marks[0].state, 'suspect');
    const html = capture();
    assert.equal(await main(['render', '--from', dir], html), 0);
    assert.match(html.stdout.t, /^<!doctype html>/);
    assert.equal(await main(['mark', '--from', dir, '--requests', answer, '--step', 'bad;label'], capture()), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function get(port, path, host = `127.0.0.1:${port}`) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('watch: only with the token and this server\'s own Host; pushes a change when marks are recorded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  const marksFile = join(dir, 'marks.jsonl');
  writeFileSync(marksFile, '');
  let builds = 0;
  const server = await startWatch({ files: [marksFile], build: () => { builds += 1; return JSON.stringify({ format: 'cloud-mapper-render/1', builds }); }, pollMs: 30 });
  try {
    const q = `?t=${server.token}`;
    assert.equal((await get(server.port, '/')).status, 403, 'no token');
    assert.equal((await get(server.port, '/?t=wrong')).status, 403);
    assert.equal((await get(server.port, `/${q}`, `evil.example:${server.port}`)).status, 421, 'a rebinding page names another host');
    const page = await get(server.port, `/${q}`);
    assert.equal(page.status, 200);
    assert.match(page.body, /new EventSource\('\/events' \+ q\)/);
    assert.equal(page.headers['referrer-policy'], 'no-referrer');
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(JSON.parse((await get(server.port, `/doc${q}`)).body).builds, 1);
    assert.equal(JSON.parse((await get(server.port, `/doc${q}`)).body).builds, 1, 'unchanged files: built once');

    const changed = new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: `/events${q}` }, (res) => {
        res.on('data', (c) => { if (String(c).includes('event: changed')) { req.destroy(); resolve(); } });
      });
      req.on('error', () => {});
      req.end();
      setTimeout(() => reject(new Error('no change event')), 3000);
    });
    await new Promise((r) => setTimeout(r, 80));
    appendFileSync(marksFile, '{"node":"x","state":"broken"}\n');
    await changed;
    assert.equal(JSON.parse((await get(server.port, `/doc${q}`)).body).builds, 2, 'rebuilt after the change');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: watch prints its URL, serves the map and stops cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    assert.equal(await main(['scan', '--env', join(FIXTURES, 'env-demo.json'), '--fixture', join(FIXTURES, 'azure-demo.json'), '--out', dir], capture()), 0);
    const io = capture();
    let served;
    const code = await main(['watch', '--from', dir], {
      ...io,
      untilStopped: async (server) => {
        const doc = await get(server.port, `/doc?t=${server.token}`);
        served = doc.body;
      },
    });
    assert.equal(code, 0);
    assert.match(io.stdout.t, /^http:\/\/127\.0\.0\.1:\d+\/\?t=[0-9a-f]{48}\n$/);
    assert.equal(JSON.parse(served).format, 'cloud-mapper-render/1');
    for (const v of REAL) assert.ok(!served.includes(v), `watch served ${v} in self mode`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
