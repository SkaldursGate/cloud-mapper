import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, renderDiff, renderMap, renderView } from '../src/scan.js';
import { diffGraphs } from '../src/output/diff.js';
import { main } from '../src/cli.js';
import { FIXTURES, readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;
const KEY = Buffer.alloc(32, 4);
const T0 = Date.parse('2026-11-26T08:00:00Z');
const T1 = Date.parse('2026-11-27T08:00:00Z');

// A later snapshot of the invented environment, with one change of each kind.
function laterRows() {
  const rows = structuredClone(azureRows);
  const agw = rows.find((r) => r.name === 'agw-demo-prod');
  agw.properties.backendHttpSettingsCollection[0].properties.port = 8080; // configuration
  agw.properties.backendAddressPools[0].properties.backendAddresses[0].ipAddress = '10.20.4.99'; // an edge moves
  const pip = structuredClone(rows.find((r) => r.name === 'pip-agw-demo-prod'));
  pip.id = pip.id.replace('pip-agw-demo-prod', 'pip-demo-new');
  pip.name = 'pip-demo-new';
  pip.properties = { ipAddress: '203.0.113.77', publicIPAllocationMethod: 'Static' };
  rows.push(pip); // added
  return rows.filter((r) => r.name !== 'log-demo-prod' && r.name !== 'stdemoconfprod'); // removed; and deleted but still referenced
}
function laterItems() {
  const items = structuredClone(k8sItems);
  items.find((i) => i.kind === 'Deployment' && i.metadata.name === 'idp-runtime').status.readyReplicas = 2; // health
  return items;
}
const older = () => buildGraph(env, { azureRows, k8sItems, now: T0 });
const newer = () => buildGraph(env, { azureRows: laterRows(), k8sItems: laterItems(), now: T1 });
const byName = (graph, name) => [...graph.nodes.values()].find((n) => n.name === name);

test('a snapshot records when it was taken', () => {
  assert.equal(older().meta.scannedAt, '2026-11-26T08:00:00Z');
});

test('the diff finds added, removed and changed nodes, with configuration and health apart', () => {
  const a = older();
  const b = newer();
  const d = diffGraphs(a.graph, b.graph);
  assert.deepEqual(d.added.map((id) => b.graph.nodes.get(id).name), ['pip-demo-new']);
  assert.deepEqual(d.removed.map((id) => a.graph.nodes.get(id).name), ['log-demo-prod']);
  const agw = d.changed.find((c) => c.id === byName(b.graph, 'agw-demo-prod').id);
  assert.deepEqual(agw.fields.map((f) => [f.name, f.before.map((v) => v.value), f.after.map((v) => v.value), f.state]),
    [['backendPort', ['8443'], ['8080'], false]]);
  const runtime = d.changed.find((c) => b.graph.nodes.get(c.id).key === 'deployment/demo-idp/idp-runtime');
  assert.ok(runtime.fields.some((f) => f.name === 'readyReplicas' && f.state));
  const storage = d.changed.find((c) => c.id === byName(b.graph, 'stdemoconfprod').id);
  assert.deepEqual(storage.fields[0], { name: 'scope', before: [{ value: 'scanned', class: 'safe' }], after: [{ value: 'outside the scan scope', class: 'safe' }], state: false },
    'a deleted resource something still references is a stub now, not a disappearance');
  const edge = (g, e) => `${g.nodes.get(e.from).name} -${e.type}-> ${g.nodes.get(e.to).name} [${e.evidence}]`;
  assert.ok(d.edgesRemoved.map((e) => edge(a.graph, e)).includes('agw-demo-prod -routes-to-> kubernetes-internal [ip-join]'));
  assert.ok(d.edgesAdded.map((e) => edge(b.graph, e)).includes('agw-demo-prod -routes-to-> snet-aks [cidr-join]'));
});

test('the diff text is tokenized with the newer scan\'s key, and hides names only the older scan had', () => {
  const a = older();
  const b = newer();
  const { output } = renderDiff(a, b, { tokenize: 'self', runKey: KEY, runId: 'r' });
  for (const v of ['log-demo-prod', 'pip-demo-new', 'agw-demo-prod', '203.0.113.77', '10.20.4.99', 'stdemoconfprod', 'kubernetes-internal']) {
    assert.ok(!output.includes(v), `leaked ${v}`);
  }
  assert.match(output, /^Compared: the scan of 2026-11-26T08:00:00Z with the scan of 2026-11-27T08:00:00Z\.$/m);
  assert.match(output, /^Nodes: 1 added, 1 removed, 2 with configuration changes, 1 with health or count changes\.$/m);
  assert.match(output, /^ {4}backendPort: 8443 -> 8080$/m);
  assert.match(output, /^Configuration changed \(2\)$/m, 'counted in nodes: the gateway and the storage account');
  assert.match(output, /^Health and counts changed \(1\)$/m);
  assert.match(output, /^ {4}scope: scanned -> outside the scan scope$/m);
  assert.match(output, /^Removed nodes \(1\)\n {2}\[NAME_LOG_SINK_[0-9a-f]{8}\] {2}log-sink/m);
  // The same token the newer scan's own view uses for the gateway.
  const view = renderView(b.graph, b.meta, { tokenize: 'self', runKey: KEY, runId: 'r', view: 'all' }).view;
  const agwToken = view.match(/^ {2}(\[NAME_GATEWAY_[0-9a-f]{8}\]) {2}gateway {2}microsoft\.network\/applicationgateways$/m)[1];
  assert.match(output, new RegExp(`^ {2}${agwToken.replace(/[[\]]/g, '\\$&')}\\n {4}backendPort`, 'm'));
});

test('the same two snapshots always give the same bytes, whatever order the APIs returned', () => {
  const a = older();
  const b = newer();
  const b2 = buildGraph(env, { azureRows: laterRows().reverse(), k8sItems: laterItems().reverse(), now: T1 });
  const first = renderDiff(a, b, { tokenize: 'self', runKey: KEY, runId: 'r' }).output;
  assert.equal(renderDiff(a, b2, { tokenize: 'self', runKey: KEY, runId: 'r' }).output, first);
  const json = JSON.parse(renderDiff(a, b, { format: 'json', tokenize: 'relay' }).output);
  assert.deepEqual(json.removed, [{ key: 'log-demo-prod', kind: 'log-sink', providerType: 'microsoft.operationalinsights/workspaces' }]);
  assert.deepEqual(json.changed.find((c) => c.key === 'agw-demo-prod').fields, [{ name: 'backendPort', kind: 'configuration', before: { values: ['8443'] }, after: { values: ['8080'] } }]);
});

test('scans of two different environments are not compared', () => {
  const a = older();
  const other = buildGraph({ ...env, name: 'other' }, { azureRows, k8sItems });
  assert.throws(() => renderDiff(a, other), /different environments/);
  assert.throws(() => renderMap(other.graph, other.meta, { against: a }), /different environments/);
});

test('the map marks what is new or changed since the earlier scan, and lists what was removed', () => {
  const a = older();
  const b = newer();
  const { doc } = renderMap(b.graph, b.meta, { format: 'json', against: a, tokenize: 'relay' });
  assert.equal(doc.since.scannedAt, '2026-11-26T08:00:00Z');
  assert.deepEqual(doc.since.counts, { added: 1, removed: 1, configuration: 2, health: 1, edgesAdded: doc.since.counts.edgesAdded, edgesRemoved: doc.since.counts.edgesRemoved });
  assert.equal(doc.nodes.find((n) => n.key === 'pip-demo-new').diff.status, 'added');
  assert.deepEqual(doc.nodes.find((n) => n.key === 'agw-demo-prod').diff.fields, [{ name: 'backendPort', kind: 'configuration', before: { values: ['8443'] }, after: { values: ['8080'] } }]);
  assert.deepEqual(doc.since.removedNodes.map((n) => n.key), ['log-demo-prod']);
  assert.ok(doc.edges.some((e) => e.from === 'agw-demo-prod' && e.to === 'snet-aks' && e.diff === 'added'));
  const { output } = renderMap(b.graph, b.meta, { format: 'html', against: a, tokenize: 'self', runKey: KEY, runId: 'r' });
  assert.ok(!output.includes('log-demo-prod') && !output.includes('pip-demo-new'), 'the page hides both scans\' names');
});

test('cli: diff two saved scans; tokens match the newer scan, and its mapping can restore the removed name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  const cap = () => ({ stdout: { t: '', write(s) { this.t += s; } }, stderr: { t: '', write(s) { this.t += s; } } });
  try {
    writeFileSync(join(dir, 'later-rows.json'), JSON.stringify(laterRows()));
    writeFileSync(join(dir, 'later-k8s.json'), JSON.stringify({ items: laterItems() }));
    const scan = (out, rows, k8s, now) => main(['scan', '--env', join(FIXTURES, 'env-demo.json'), '--fixture', rows, '--k8s-fixture', k8s,
      '--out', join(dir, out), '--now', now, '--view', 'all'], cap());
    assert.equal(await scan('monday', join(FIXTURES, 'azure-demo.json'), join(FIXTURES, 'k8s-demo.json'), '2026-11-26T08:00:00Z'), 0);
    const tuesday = cap();
    assert.equal(await main(['scan', '--env', join(FIXTURES, 'env-demo.json'), '--fixture', join(dir, 'later-rows.json'), '--k8s-fixture', join(dir, 'later-k8s.json'),
      '--out', join(dir, 'tuesday'), '--now', '2026-11-27T08:00:00Z', '--view', 'all'], tuesday), 0);

    const out = cap();
    assert.equal(await main(['diff', '--from', join(dir, 'tuesday'), '--against', join(dir, 'monday')], out), 0);
    assert.ok(!out.stdout.t.includes('log-demo-prod'));
    const agwToken = tuesday.stdout.t.match(/^ {2}(\[NAME_GATEWAY_[0-9a-f]{8}\]) {2}gateway {2}microsoft\.network\/applicationgateways$/m)[1];
    assert.ok(out.stdout.t.includes(`  ${agwToken}\n    backendPort: 8443 -> 8080`), 'the newer scan\'s token');
    const removedToken = out.stdout.t.match(/^Removed nodes \(1\)\n {2}(\[NAME_LOG_SINK_[0-9a-f]{8}\])/m)[1];
    assert.equal(JSON.parse(readFileSync(join(dir, 'tuesday', 'mapping.json'), 'utf8'))[removedToken], 'log-demo-prod');

    // Relay mode prints real values for the redact step, which reads <from>/dictionary.json: the
    // removed name exists only in the older scan, so it must have been added there.
    const relay = cap();
    assert.equal(await main(['diff', '--from', join(dir, 'tuesday'), '--against', join(dir, 'monday'), '--tokenize', 'relay'], relay), 0);
    assert.ok(relay.stdout.t.includes('log-demo-prod'), 'relay mode is real values');
    const dictionary = JSON.parse(readFileSync(join(dir, 'tuesday', 'dictionary.json'), 'utf8'));
    for (const name of relay.stdout.t.match(/log-demo-prod|pip-demo-new|stdemoconfprod/g)) assert.ok(name in dictionary, `the redact step would miss ${name}`);

    assert.equal(await main(['diff', '--from', join(dir, 'tuesday')], cap()), 2, '--against is required');
    assert.equal(await main(['diff', '--from', join(dir, 'tuesday'), '--against', join(dir, 'monday'), '--format', 'html'], cap()), 2);
    const map = cap();
    assert.equal(await main(['render', '--from', join(dir, 'tuesday'), '--against', join(dir, 'monday'), '--format', 'json'], map), 0);
    assert.equal(JSON.parse(map.stdout.t).since.counts.removed, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
