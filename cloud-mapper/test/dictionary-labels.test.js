import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../src/graph/graph.js';
import { addAzureResources } from '../src/collectors/azure/normalize.js';
import { buildGraph } from '../src/scan.js';
import { buildDictionary } from '../src/output/dictionary.js';
import { loadPolicy } from '../src/classify/policy.js';
import { readFixture } from './helpers.js';

const SUB = '00000000-0000-0000-0000-000000000000';
const vmss = (name, rg) => ({
  id: `/subscriptions/${SUB}/resourceGroups/${rg}/providers/Microsoft.Compute/virtualMachineScaleSets/${name}`,
  name, type: 'Microsoft.Compute/virtualMachineScaleSets', resourceGroup: rg, subscriptionId: SUB, location: 'swedencentral',
  sku: { name: 'Standard_D4s_v5', capacity: 2 }, properties: {},
});

test('a scale set is labelled a node pool when AKS named it, else a scale set, never a workload', () => {
  const graph = new Graph();
  addAzureResources([vmss('aks-default-12345678-vmss', 'MC_rg-demo_aks-demo_swedencentral'), vmss('vmss-demo-web', 'rg-demo')], graph);
  const dict = buildDictionary(graph, loadPolicy('strict'));
  assert.equal(dict.get('aks-default-12345678-vmss'), 'NAME_NODE_POOL');
  assert.equal(dict.get('vmss-demo-web'), 'NAME_SCALE_SET');
  // The label survives graph.local.json, which render and diff read back.
  const again = buildDictionary(Graph.fromJSON(JSON.parse(JSON.stringify(graph.toJSON()))), loadPolicy('strict'));
  assert.equal(again.get('aks-default-12345678-vmss'), 'NAME_NODE_POOL');
});

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;
const withImage = (from, to) => JSON.parse(JSON.stringify(k8sItems).replaceAll(from, to));
const scan = (items) => buildGraph(env, { azureRows, k8sItems: items, since: '14d', now: Date.parse('2026-11-26T10:00:00Z') }).graph;

test('a private registry is labelled a registry, not by the workload that pulls from it', () => {
  const graph = scan(withImage('registry.k8s.io/ingress-nginx/controller', 'registry.demo-corp.se/ingress-nginx/controller'));
  assert.equal(buildDictionary(graph, loadPolicy('strict')).get('registry.demo-corp.se'), 'HOST_REGISTRY');
});

test("a vendor's own registry and its product path stay readable", () => {
  const graph = scan(withImage('registry.k8s.io/ingress-nginx/controller', 'docker.elastic.co/beats/filebeat'));
  const dict = buildDictionary(graph, loadPolicy('strict'));
  assert.equal(dict.get('docker.elastic.co'), undefined);
  assert.equal(dict.get('beats/filebeat'), undefined);
});

test("an application gateway's listeners, rules and other parts are hidden, each labelled by what it is", () => {
  const part = (name) => ({ name, properties: {} });
  const graph = new Graph();
  addAzureResources([{
    id: `/subscriptions/${SUB}/resourceGroups/rg-demo/providers/Microsoft.Network/applicationGateways/agw-demo`,
    name: 'agw-demo', type: 'Microsoft.Network/applicationGateways', resourceGroup: 'rg-demo', subscriptionId: SUB, location: 'swedencentral',
    properties: {
      httpListeners: [part('lstn-demo-shop')], requestRoutingRules: [part('rule-demo-shop')],
      backendAddressPools: [part('pool-demo-shop')], backendHttpSettingsCollection: [part('settings-demo-shop')],
      probes: [part('probe-demo-shop')], urlPathMaps: [part('paths-demo-shop')], redirectConfigurations: [part('redirect-demo-shop')],
      rewriteRuleSets: [part('rewrite-demo-shop')], sslCertificates: [part('cert-demo-shop')],
    },
  }], graph);
  const dict = buildDictionary(graph, loadPolicy('strict'));
  assert.equal(dict.get('agw-demo'), 'NAME_GATEWAY');
  assert.deepEqual(
    ['lstn', 'rule', 'pool', 'settings', 'probe', 'paths', 'redirect', 'rewrite', 'cert'].map((p) => dict.get(`${p}-demo-shop`)),
    ['NAME_GATEWAY_LISTENER', 'NAME_GATEWAY_RULE', 'NAME_GATEWAY_POOL', 'NAME_GATEWAY_SETTINGS', 'NAME_GATEWAY_PROBE',
      'NAME_GATEWAY_PATH_MAP', 'NAME_GATEWAY_REDIRECT', 'NAME_GATEWAY_REWRITE', 'NAME_CERTIFICATE'],
  );
});

test('an ordinary word is no dictionary value; a longer name holding one still is', () => {
  const graph = new Graph();
  addAzureResources([vmss('database', 'rg-demo'), vmss('vmss-demo-database', 'rg-demo')], graph);
  const dict = buildDictionary(graph, loadPolicy('strict'));
  assert.equal(dict.has('database'), false);
  assert.equal(dict.get('vmss-demo-database'), 'NAME_SCALE_SET');
});

test("the env file's readableNames stay out of the dictionary, also after graph.local.json", () => {
  const graph = buildGraph({ ...env, readableNames: [' demo-idp '] }, { azureRows, k8sItems }).graph;
  assert.equal(buildDictionary(graph, loadPolicy('strict')).has('demo-idp'), false);
  assert.equal(buildDictionary(scan(k8sItems), loadPolicy('strict')).has('demo-idp'), true, 'without the list it is a name');
  const again = Graph.fromJSON(JSON.parse(JSON.stringify(graph.toJSON())));
  assert.equal(buildDictionary(again, loadPolicy('strict')).has('demo-idp'), false);
  assert.throws(() => buildGraph({ ...env, readableNames: ['ok', ''] }, { azureRows, k8sItems }), /readableNames/);
});
