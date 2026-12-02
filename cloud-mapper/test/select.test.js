import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph, renderView } from '../src/scan.js';
import { selectRequestPaths, expandSelection, resolveNodeRef, parseExpandRequests } from '../src/output/select.js';
import { main } from '../src/cli.js';
import { FIXTURES, readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;
const demo = (e = env) => buildGraph(e, { azureRows, k8sItems });

const names = (graph, ids) => [...ids].map((id) => graph.nodes.get(id).key);

test('EXPAND lines are read out of a planner answer; everything else is ignored', () => {
  const text = [
    'The backend looks unhealthy.',
    'FETCH appgw-backend-health node=agw-demo-prod',
    'EXPAND node=vnet-demo-prod depth=2',
    '  EXPAND node="deployment/demo-idp/idp-runtime"',
    'EXPAND node=x depth=9',
    'please EXPAND node=y',
  ].join('\n');
  assert.deepEqual(parseExpandRequests(text), [
    { ref: 'vnet-demo-prod', depth: 2 },
    { ref: 'deployment/demo-idp/idp-runtime', depth: 1 },
    { ref: 'x', depth: 3 },
  ]);
});

test('a load balancer reached on one frontend forwards only to the Service on that frontend', () => {
  // A second frontend on the internal load balancer, used by idp-admin; the gateway targets the first.
  const rows = structuredClone(azureRows);
  const lb = rows.find((r) => r.name === 'kubernetes-internal');
  lb.properties.frontendIPConfigurations.push({ properties: { privateIPAddress: '10.20.4.20', subnet: lb.properties.frontendIPConfigurations[0].properties.subnet } });
  const items = structuredClone(k8sItems);
  const admin = items.find((i) => i.kind === 'Service' && i.metadata.name === 'idp-admin');
  admin.spec.type = 'LoadBalancer';
  admin.status = { loadBalancer: { ingress: [{ ip: '10.20.4.20' }] } };

  const { graph } = buildGraph(env, { azureRows: rows, k8sItems: items });
  const edge = (from, to) => graph.edges.find((e) => graph.nodes.get(e.from).key === from && graph.nodes.get(e.to).key === to);
  assert.ok(edge('kubernetes-internal', 'service/demo-idp/idp-admin'), 'the load balancer does route to idp-admin');
  const shown = names(graph, selectRequestPaths(graph).ids);
  assert.ok(shown.includes('service/demo-idp/idp-admin'), 'one hop around the path');
  assert.ok(!shown.includes('statefulset/demo-idp/idp-admin'), 'but it is not on the gateway\'s path, so its workload is not');
  assert.ok(shown.includes('deployment/demo-idp/idp-runtime'));

  // Reached on an address no Service claims, the load balancer forwards to all of them.
  lb.properties.frontendIPConfigurations[1].properties.privateIPAddress = '10.20.4.30';
  admin.status.loadBalancer.ingress[0].ip = '10.20.4.30';
  const agw = rows.find((r) => r.name === 'agw-demo-prod');
  JSON.stringify(agw).includes('10.20.4.10') || assert.fail('the gateway fixture targets 10.20.4.10');
  const svc = items.find((i) => i.kind === 'Service' && i.metadata.name === 'ingress-nginx-controller');
  svc.status.loadBalancer.ingress[0].ip = '10.20.4.99';
  const all = buildGraph(env, { azureRows: rows, k8sItems: items });
  assert.ok(names(all.graph, selectRequestPaths(all.graph).ids).includes('statefulset/demo-idp/idp-admin'));
});

test('a ClusterIP Service is never an entry point, though nothing in the graph calls it', () => {
  const { graph } = demo();
  const sel = selectRequestPaths(graph);
  assert.ok(sel.entries.every((id) => graph.nodes.get(id).reach !== 'internal'));
  assert.equal(graph.nodes.get([...graph.nodes.keys()].find((id) => graph.nodes.get(id).key === 'service/demo-idp/idp-admin')).reach, 'internal');
  const shown = names(graph, sel.ids);
  assert.ok(!shown.includes('statefulset/demo-idp/idp-admin'), 'idp-admin is reached only through its ClusterIP Service');
});

test('join addresses stay out of every view', () => {
  const { graph, meta } = demo();
  assert.ok(graph.edges.some((e) => e.via?.length), 'ip joins record their address');
  const before = ['paths', 'all'].map((view) => renderView(graph, meta, { tokenize: 'relay', view }).view);
  for (const e of graph.edges) delete e.via;
  const after = ['paths', 'all'].map((view) => renderView(graph, meta, { tokenize: 'relay', view }).view);
  assert.deepEqual(after, before, 'the addresses change which nodes are on a path, never what a line says');
});

test('the default view is the request path, its dependency chains and one hop around it', () => {
  const { graph } = demo();
  const shown = names(graph, selectRequestPaths(graph).ids);
  for (const k of [
    'Cloudflare', 'tm-demo-prod', 'pip-agw-demo-prod', 'agw-demo-prod', 'kubernetes-internal',
    'service/ingress-nginx/ingress-nginx-controller', 'idp-login', 'deployment/demo-idp/idp-runtime',
    // dependencies, followed to the end of the chain
    'idp-db-credentials', 'demo-kv-store', 'kv-customer-demo.vault.azure.net', 'serviceaccount/demo-idp/idp-runtime',
    'id-demo-idsrv', 'idp-kv', 'kv-demo-mgmt', 'idp-config', 'acrdemoprod.azurecr.io',
    // one hop around the path
    'waf-demo-prod', 'snet-appgw', 'aks-demo-prod',
  ]) assert.ok(shown.includes(k), `expected ${k} in the view`);
  for (const k of ['psql-demo-prod', 'idp-legacy', 'log-demo-prod', 'stdemoconfprod', 'privatelink.postgres.database.azure.com']) {
    assert.ok(!shown.includes(k), `expected ${k} to be left out`);
  }
});

test('declared entry points replace the detected ones', () => {
  const { graph } = demo();
  const sel = selectRequestPaths(graph, { entrypoints: ['tm-demo-prod', 'not-a-node'] });
  const shown = names(graph, sel.ids);
  assert.ok(shown.includes('agw-demo-prod'));
  assert.ok(shown.includes('Cloudflare'), 'one hop upstream of the entry point is still shown');
  assert.ok(!shown.includes('pip-afw-demo-prod') && !shown.includes('afw-demo-prod'), 'the firewall is on a path only from its public IP');
  assert.equal(sel.unresolved, 1);
});

test('a graph without flow edges has no path to trim to and is shown whole', () => {
  const { graph, meta } = buildGraph({ name: 't' }, { k8sItems: k8sItems.filter((i) => i.kind === 'PersistentVolumeClaim') });
  assert.equal(selectRequestPaths(graph), null);
  const { view } = renderView(graph, meta, {});
  assert.doesNotMatch(view, /^View:/m);
});

test('nodes are found by key, or by a name only one node has', () => {
  const { graph } = demo();
  assert.equal(resolveNodeRef(graph, 'AGW-DEMO-PROD')?.name, 'agw-demo-prod');
  assert.equal(resolveNodeRef(graph, 'deployment/demo-idp/idp-runtime')?.providerType, 'apps/deployment');
  assert.equal(resolveNodeRef(graph, 'idp-runtime'), undefined, 'three nodes share the name');
});

test('EXPAND adds the neighbourhood to the depth asked, at most 3', () => {
  const { graph } = demo();
  const vnet = resolveNodeRef(graph, 'vnet-demo-prod');
  const one = names(graph, expandSelection(graph, new Set(), vnet.id, 1));
  assert.ok(one.includes('snet-db') && one.includes('privatelink.postgres.database.azure.com'));
  assert.ok(!one.includes('psql-demo-prod'));
  const two = names(graph, expandSelection(graph, new Set(), vnet.id, 2));
  assert.ok(two.includes('psql-demo-prod'));
  assert.deepEqual(expandSelection(graph, new Set(), vnet.id, 99), expandSelection(graph, new Set(), vnet.id, 3));
});

test('the trimmed view says what it left out and where an EXPAND would add something', () => {
  const { graph, meta } = demo();
  const { view, stats } = renderView(graph, meta, { tokenize: 'relay' });
  assert.ok(stats.shown < stats.nodes);
  assert.match(view, new RegExp(`^View: .*; ${stats.shown} of ${stats.nodes} nodes\\.$`, 'm'));
  assert.match(view, /^ {2}vnet-demo-prod {2}network .*\n(?: {4}.*\n)*? {4}\+3 edge\(s\) to nodes not shown$/m);
  assert.match(view, /^Not shown \(\d+\): .*database x1/m);
  assert.doesNotMatch(view, /psql-demo-prod/, 'edges to hidden nodes are not drawn');
});

test('an EXPAND that matches nothing is counted, never echoed', () => {
  const { graph, meta } = demo();
  const { view } = renderView(graph, meta, { tokenize: 'relay', requests: 'EXPAND node=kv-secret-sounding-name\nEXPAND node=vnet-demo-prod' });
  assert.match(view, /^Expansion: 1 EXPAND request\(s\) matched, 1 matched no node\.$/m);
  assert.ok(!view.includes('kv-secret-sounding-name'));
  assert.match(view, /psql-demo-prod|snet-db/);
});

function capture() {
  const out = { text: '', write(s) { this.text += s; } };
  const err = { text: '', write(s) { this.text += s; } };
  return { stdout: out, stderr: err };
}

const SCAN = ['scan', '--env', join(FIXTURES, 'env-demo.json'), '--fixture', join(FIXTURES, 'azure-demo.json'),
  '--k8s-fixture', join(FIXTURES, 'k8s-demo.json')];

test('cli view: self mode reuses the scan tokens and reads tokenized EXPAND references', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    const first = capture();
    assert.equal(await main([...SCAN, '--out', dir, '--tokenize', 'self'], first), 0);
    assert.ok(existsSync(join(dir, 'token.json')));
    const vnetToken = first.stdout.text.match(/^ {2}(\[NAME_NETWORK_[0-9a-f]{8}\]) {2}network {2}microsoft\.network\/virtualnetworks$/m)[1];

    const req = join(dir, 'answer.txt');
    writeFileSync(req, `EXPAND node=${vnetToken} depth=2\n`);
    const second = capture();
    assert.equal(await main(['view', '--from', dir, '--requests', req, '--tokenize', 'self'], second), 0);
    assert.match(second.stdout.text, /^Expansion: 1 EXPAND request\(s\) matched, 0 matched no node\.$/m);
    assert.ok(second.stdout.text.includes(vnetToken), 'the same node keeps its token');
    assert.doesNotMatch(second.stdout.text, /psql-demo-prod|10\.20\./);
    const mapping = JSON.parse(readFileSync(join(dir, 'mapping.json'), 'utf8'));
    assert.ok(Object.values(mapping).includes('psql-demo-prod'), 'tokens new to this view are added to the mapping');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli view: relay mode needs no key; self mode without one is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
  try {
    assert.equal(await main([...SCAN, '--out', dir, '--tokenize', 'relay'], capture()), 0);
    const relay = capture();
    assert.equal(await main(['view', '--from', dir, '--view', 'all', '--tokenize', 'relay'], relay), 0);
    assert.doesNotMatch(relay.stdout.text, /^View:/m);
    const self = capture();
    assert.equal(await main(['view', '--from', dir], self), 1, 'self is the default, and this scan was relay');
    assert.match(self.stderr.text, /needs .*token.json/);
    assert.equal(await main(['view', '--from', dir, '--view', 'some'], capture()), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
