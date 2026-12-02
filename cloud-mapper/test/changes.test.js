import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, renderView, renderChangesJson } from '../src/scan.js';
import { displayPath } from '../src/collectors/azure/changes.js';
import { changesQuery, collectResourceChanges } from '../src/collectors/azure/resource-graph.js';
import { parseSince } from '../src/util/since.js';
import { main } from '../src/cli.js';
import { FIXTURES, readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;
const azureChanges = readFixture('azure-changes-demo.json');
const NOW = Date.parse('2026-11-26T10:00:00Z');
const demo = (changes = azureChanges, items = k8sItems) =>
  buildGraph(env, { azureRows, k8sItems: items, azureChanges: changes, since: '6h', now: NOW });
const byTarget = (graph, name) => graph.changes.find((c) => (c.node ? graph.nodes.get(c.node).name : c.target.name) === name);
const field = (entry, suffix) => entry.fields.find((f) => f.path.endsWith(suffix));

test('change windows: 30m to 14d', () => {
  assert.equal(parseSince('6h'), 6 * 3_600_000);
  for (const bad of ['15d', '0h', '6', 'h', '6 h', '1w']) assert.throws(() => parseSince(bad), /--since/);
});

test('the changes query is windowed, scoped and quotes resource groups', () => {
  const q = changesQuery(["rg-o'brien"], '6h');
  assert.match(q, /^resourcechanges \| /);
  assert.match(q, /where at > ago\(6h\)/);
  assert.ok(q.includes("in~ ('rg-o\\'brien')"));
  assert.throws(() => changesQuery([], '6h); evil'), /30m, 6h or 2d/);
});

test('changes are collected per scope and paged', async () => {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const page = bodies.length === 1 ? { data: [{ id: 'A' }], $skipToken: 't' } : { data: [{ id: 'B' }, { id: 'a' }] };
    return { ok: true, json: async () => page };
  };
  const rows = await collectResourceChanges([{ subscription: 's1' }], '2d', { token: 'x', fetchImpl });
  assert.deepEqual(rows.map((r) => r.id), ['a', 'B']);
  assert.match(bodies[0].query, /ago\(2d\)/);
  assert.equal(bodies[1].options.$skipToken, 't');
});

test('property paths are shown only up to a key that is not a plain identifier, and tags never', () => {
  assert.equal(displayPath('properties.backendAddressPools[0].properties.backendAddresses[0].ipAddress'),
    'properties.backendAddressPools[0].properties.backendAddresses[0].ipAddress');
  assert.equal(displayPath('identity.userAssignedIdentities./subscriptions/0000/resourceGroups/rg/x.principalId'), 'identity.userAssignedIdentities.*');
  assert.equal(displayPath('tags.Owner'), 'tags.*');
});

test('a classified property keeps its values; anything else says only that it changed', () => {
  const { graph } = demo();
  const agw = byTarget(graph, 'agw-demo-prod');
  assert.equal(agw.node, '/subscriptions/00000000-0000-0000-0000-00000000aaaa/resourcegroups/rg-demo-prod/providers/microsoft.network/applicationgateways/agw-demo-prod');
  assert.deepEqual(field(agw, 'ipAddress'), { path: 'properties.backendAddressPools[0].properties.backendAddresses[0].ipAddress', class: 'private-address', before: '10.20.4.10', after: '10.20.4.11' });
  assert.deepEqual(field(agw, 'keyVaultSecretId'), { path: 'properties.sslCertificates[1].properties.keyVaultSecretId', class: 'public-endpoint', before: 'kv-customer-demo.vault.azure.net', after: 'kv-customer-demo.vault.azure.net' }, 'a URL is cut to its host');
  assert.deepEqual(field(agw, 'priority'), { path: 'properties.requestRoutingRules[0].properties.priority' });
  assert.deepEqual(field(agw, 'tags.*'), { path: 'tags.*' });
  assert.deepEqual(field(agw, 'userAssignedIdentities.*'), { path: 'identity.userAssignedIdentities.*' });
  assert.equal(agw.actor, 'ops.person@demo-bank.example');
  assert.equal(agw.client, 'Azure Portal');
});

test('a field whose old and new values classify differently takes the stricter class', () => {
  const nsg = byTarget(demo().graph, 'nsg-demo-prod');
  assert.equal(field(nsg, 'sourceAddressPrefix').class, 'public-endpoint', 'a service tag replaced by a public range');
  assert.equal(field(nsg, 'access').class, 'safe');
});

test('a deleted resource is named by its target, and Unspecified actors and clients are dropped', () => {
  const del = byTarget(demo().graph, 'nsg-demo-legacy');
  assert.equal(del.node, null);
  assert.deepEqual(del.target, { name: 'nsg-demo-legacy', providerType: 'microsoft.network/networksecuritygroups', kind: 'network', nameClass: 'internal-name' });
  assert.equal(del.changeType, 'delete');
  assert.ok(!('actor' in del) && !('client' in del));
});

test('the window drops older changes and the order does not depend on the source order', () => {
  const a = demo();
  const b = demo([...azureChanges].reverse(), [...k8sItems].reverse());
  assert.ok(!a.graph.changes.some((c) => c.at.startsWith('2026-11-24')), 'the vault change is 2 days old');
  assert.ok(!a.graph.changes.some((c) => c.at.startsWith('2026-10-01')), 'the old ingress rollout');
  assert.deepEqual(a.graph.changes.map((c) => c.at), ['2026-11-26T08:55:00Z', '2026-11-26T08:40:00Z', '2026-11-26T07:15:00Z', '2026-11-26T06:05:00Z']);
  assert.equal(renderView(b.graph, b.meta, { tokenize: 'relay' }).view, renderView(a.graph, a.meta, { tokenize: 'relay' }).view);
});

test('a Deployment rollout lists its revision and the image tag it changed', () => {
  const { graph } = demo();
  const rollout = graph.changes.find((c) => c.source === 'kubernetes');
  assert.equal(graph.nodes.get(rollout.node).key, 'deployment/demo-idp/idp-runtime');
  assert.deepEqual(rollout.fields, [
    { path: 'revision', class: 'safe', after: '5' },
    { path: 'containers[0].imageTag', class: 'safe', before: '9.0.3', after: '9.1.0' },
  ]);
});

test('a rollback is dated by the Deployment when it is the current revision, else only bounded', () => {
  // idp-runtime: rev 4 (9.0.3) rolled back to as rev 6, then a new rev 7 (9.2.0) is current.
  const items = structuredClone(k8sItems);
  const rs4 = items.find((i) => i.metadata?.name === 'idp-runtime-5c4b3a291');
  rs4.metadata.annotations = { 'deployment.kubernetes.io/revision': '6', 'deployment.kubernetes.io/revision-history': '4' };
  items.push({ ...structuredClone(rs4), metadata: { ...structuredClone(rs4.metadata), name: 'idp-runtime-8a8a8a8a8', creationTimestamp: '2026-11-26T09:40:00Z',
    annotations: { 'deployment.kubernetes.io/revision': '7' } }, spec: { template: { spec: { containers: [{ name: 'idp', image: 'acrdemoprod.azurecr.io/demo/idp:9.2.0' }] } } } });
  const dep = items.find((i) => i.kind === 'Deployment' && i.metadata.name === 'idp-runtime');
  dep.metadata.annotations = { ...dep.metadata.annotations, 'deployment.kubernetes.io/revision': '7' };
  dep.status.conditions.push({ type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable', lastUpdateTime: '2026-11-26T09:45:10Z' });

  const { graph, meta } = demo(azureChanges, items);
  const runtime = graph.changes.filter((c) => c.source === 'kubernetes' && graph.nodes.get(c.node).name === 'idp-runtime');
  const byRevision = (r) => runtime.find((c) => c.fields[0].after === String(r));
  assert.deepEqual([byRevision(7).at, byRevision(7).changeType, byRevision(7).atBound], ['2026-11-26T09:40:00Z', 'rollout', undefined],
    'a new ReplicaSet is dated by its creation, when the rollout started');
  assert.deepEqual([byRevision(6).at, byRevision(6).changeType, byRevision(6).atBound], ['2026-11-26T08:55:00Z', 'rollback', 'after'],
    'a rollback is after the revision before it, not at the old ReplicaSet\'s creation');
  assert.deepEqual(byRevision(6).fields[1], { path: 'containers[0].imageTag', class: 'safe', before: '9.1.0', after: '9.0.3' });
  assert.match(renderView(graph, meta, { tokenize: 'relay' }).view, /after 2026-11-26T08:55:00Z {2}rollback {2}deployment\/demo-idp\/idp-runtime/);

  // Without rev 7, the rollback is the current revision and the Deployment says when it finished.
  const current = items.filter((i) => i.metadata?.name !== 'idp-runtime-8a8a8a8a8');
  current.find((i) => i.kind === 'Deployment' && i.metadata.name === 'idp-runtime').metadata.annotations['deployment.kubernetes.io/revision'] = '6';
  const rolledBack = demo(azureChanges, current).graph.changes.find((c) => c.changeType === 'rollback');
  assert.deepEqual([rolledBack.at, rolledBack.atBound], ['2026-11-26T09:45:10Z', undefined]);
});

test('change times are whole seconds, and the platform actor System is shown as it is', () => {
  const rows = structuredClone(azureChanges);
  rows[0].at = rows[0].at.replace('Z', '.621Z');
  rows[0].changedBy = 'System';
  const { graph, meta } = demo(rows);
  assert.ok(graph.changes.every((c) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(c.at)));
  const { view, dictionary } = renderView(graph, meta);
  assert.ok(!('System' in dictionary));
  assert.match(renderView(graph, meta, { tokenize: 'self' }).view, / by System/);
  assert.ok(view.includes(' by System'));
});

test('the kubernetes Service and default ServiceAccounts keep their names, so the words stay readable', () => {
  const items = [...structuredClone(k8sItems),
    { apiVersion: 'v1', kind: 'Service', metadata: { name: 'kubernetes', namespace: 'default' }, spec: { type: 'ClusterIP', clusterIP: '10.0.0.1', ports: [{ port: 443 }] } },
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'default', namespace: 'demo-idp' } }];
  const { graph, meta } = demo(azureChanges, items);
  const { dictionary } = renderView(graph, meta);
  assert.ok(!('kubernetes' in dictionary) && !('default' in dictionary));
  assert.match(renderView(graph, meta, { tokenize: 'self' }).view, /\[kubernetes\]$/m);
});

test('the view shows recent changes readable where safe and tokenized where not', () => {
  const { graph, meta } = demo();
  const { view } = renderView(graph, meta, { tokenize: 'self' });
  for (const v of ['ops.person@demo-bank.example', 'aaaabbbb-0000-1111-2222-333344445555', '10.20.4.11', 'nsg-demo-legacy',
    'partner-cert', 'cost-owner', 'team-idp', 'id-demo-idsrv', '/secrets/']) {
    assert.ok(!view.includes(v), `leaked a ${v.length}-char value`);
  }
  for (const v of ['Recent changes (last 6h): 4', 'access: Allow -> Deny', 'containers[0].imageTag: 9.0.3 -> 9.1.0', 'via Azure Portal',
    'backendHttpSettingsCollection[0].properties.port: 8443 -> 8080', 'priority: changed', 'tags.*: changed', 'revision: 5']) {
    assert.ok(view.includes(v), `expected "${v}"`);
  }
  assert.match(view, /ipAddress: \[IP_LOAD_BALANCER_[0-9a-f]{8}\] -> \[IP_GATEWAY_[0-9a-f]{8}\]/, 'the new backend IP is no longer the load balancer');
  assert.match(view, /delete {2}\[NAME_NETWORK_[0-9a-f]{8}\] \(microsoft\.network\/networksecuritygroups, not in the graph\)/);
});

test('the relay dictionary covers every changed value it must hide', () => {
  const { graph, meta } = demo();
  const { dictionary } = renderView(graph, meta);
  assert.equal(dictionary['ops.person@demo-bank.example'], 'ID_ACTOR');
  assert.equal(dictionary['10.20.4.11'], 'IP_GATEWAY');
  assert.equal(dictionary['nsg-demo-legacy'], 'NAME_NETWORK');
  assert.ok(!('team-idp@demo-bank.example' in dictionary), 'unclassified values are never kept, so never need hiding');
});

test('without --since there are no changes and no section', () => {
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems, azureChanges });
  assert.equal(graph.changes.length, 0);
  assert.doesNotMatch(renderView(graph, meta).view, /Recent changes/);
});

function capture() {
  const out = { text: '', write(s) { this.text += s; } };
  const err = { text: '', write(s) { this.text += s; } };
  return { stdout: out, stderr: err };
}

test('cli: scan --since reads the changes fixture, and changes prints the timeline as tokenized JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    const scan = capture();
    assert.equal(await main(['scan', '--env', join(FIXTURES, 'env-demo.json'), '--fixture', join(FIXTURES, 'azure-demo.json'),
      '--k8s-fixture', join(FIXTURES, 'k8s-demo.json'), '--changes-fixture', join(FIXTURES, 'azure-changes-demo.json'),
      '--since', '6h', '--now', '2026-11-26T10:00:00Z', '--out', dir, '--tokenize', 'self'], scan), 0);
    assert.match(scan.stderr.text, /, 4 change\(s\),/);
    const nsgToken = scan.stdout.text.match(/update {2}(\[NAME_NETWORK_[0-9a-f]{8}\]) {2}by/)[1];

    const out = capture();
    assert.equal(await main(['changes', '--from', dir, '--tokenize', 'self'], out), 0);
    const timeline = JSON.parse(out.stdout.text);
    assert.equal(timeline.since, '6h');
    assert.equal(timeline.changes.length, 4);
    const nsg = timeline.changes.find((c) => c.node === nsgToken);
    assert.deepEqual(nsg.fields[0], { path: 'properties.securityRules[1].properties.access', before: 'Allow', after: 'Deny' });
    const agw = timeline.changes.find((c) => c.client === 'Azure Portal');
    assert.deepEqual(agw.fields.find((f) => f.path.endsWith('priority')), { path: 'properties.requestRoutingRules[0].properties.priority', changed: true });
    assert.doesNotMatch(out.stdout.text, /demo-bank|10\.20\.|nsg-demo/);

    assert.equal(await main(['scan', '--env', join(FIXTURES, 'env-demo.json'), '--since', '3w'], capture()), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
