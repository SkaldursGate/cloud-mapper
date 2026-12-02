import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../src/graph/graph.js';
import { addAzureResources, kindForHost, parseArmId } from '../src/collectors/azure/normalize.js';
import { resolveJoins } from '../src/rules/joins.js';
import { applyAnnotations, applyExternals } from '../src/overlays.js';
import { readFixture, edgeStrings } from './helpers.js';

function demoGraph() {
  const graph = new Graph();
  const { unmapped } = addAzureResources(readFixture('azure-demo.json'), graph);
  resolveJoins(graph, { kindForHost });
  return { graph, unmapped };
}

test('declared ARM references become edges', () => {
  const edges = edgeStrings(demoGraph().graph);
  for (const e of [
    'agw-demo-prod -exposed-via-> pip-agw-demo-prod [declared-by-api]',
    'agw-demo-prod -in-subnet-> snet-appgw [declared-by-api]',
    'agw-demo-prod -protected-by-> waf-demo-prod [declared-by-api]',
    'tm-demo-prod -routes-to-> pip-agw-demo-prod [declared-by-api]',
    'pe-stdemoconfprod-file -private-link-to-> stdemoconfprod [declared-by-api]',
    'snet-aks -protected-by-> nsg-demo-prod [declared-by-api]',
    'snet-aks -part-of-> vnet-demo-prod [declared-by-api]',
    'aks-demo-prod -manages-> kubernetes-internal [declared-by-api]',
  ]) assert.ok(edges.includes(e), `missing ${e}`);
});

test('the gateway backend IP joins to the Kubernetes internal load balancer', () => {
  assert.ok(edgeStrings(demoGraph().graph).includes('agw-demo-prod -routes-to-> kubernetes-internal [ip-join]'));
});

test('DNS and the default route both lead to the firewall by IP', () => {
  const edges = edgeStrings(demoGraph().graph);
  assert.ok(edges.includes('vnet-demo-prod -resolves-via-> afw-demo-prod [ip-join]'));
  assert.ok(edges.includes('rt-demo-prod -next-hop-> afw-demo-prod [ip-join]'));
});

test('a vault URL joins to the vault in scope, and becomes an external stub when out of scope', () => {
  const { graph } = demoGraph();
  const edges = edgeStrings(graph);
  assert.ok(edges.includes('agw-demo-prod -reads-secret-from-> kv-demo-mgmt [hostname-join]'));
  const stub = graph.nodes.get('host:kv-customer-demo.vault.azure.net');
  assert.equal(stub.kind, 'secret-store');
  assert.equal(stub.managed, 'external');
});

test('the private DNS zone in the central subscription links to the VNet', () => {
  const edges = edgeStrings(demoGraph().graph);
  assert.ok(edges.includes('privatelink.postgres.database.azure.com -linked-to-> vnet-demo-prod [declared-by-api]'));
  assert.ok(edges.includes('psql-demo-prod -resolves-via-> privatelink.postgres.database.azure.com [declared-by-api]'));
});

test('one edge per pair and type, even when an id and a host both point at the same target', () => {
  const tmToPip = edgeStrings(demoGraph().graph).filter((e) => e.startsWith('tm-demo-prod -routes-to-> pip-agw-demo-prod'));
  assert.equal(tmToPip.length, 1);
});

test('unmatched references become suggestions; unknown types are counted, not mapped', () => {
  const { graph, unmapped } = demoGraph();
  assert.deepEqual(graph.suggestions.map((s) => `${s.kind}:${s.value}`), ['host:legacy.demo-bank.example']);
  assert.deepEqual(unmapped, { 'microsoft.compute/disks': 2 });
});

test('an out-of-scope ARM reference becomes a typed external stub', () => {
  const graph = new Graph();
  addAzureResources([{
    id: '/subscriptions/s1/resourceGroups/rg/providers/Microsoft.Network/privateEndpoints/pe1', name: 'pe1',
    type: 'Microsoft.Network/privateEndpoints', resourceGroup: 'rg', subscriptionId: 's1',
    properties: { privateLinkServiceConnections: [{ properties: { privateLinkServiceId: '/subscriptions/s2/resourceGroups/other/providers/Microsoft.KeyVault/vaults/kv-far' } }] },
  }], graph);
  const stub = graph.nodes.get('/subscriptions/s2/resourcegroups/other/providers/microsoft.keyvault/vaults/kv-far');
  assert.equal(stub.kind, 'secret-store');
  assert.equal(stub.managed, 'external');
});

test('parseArmId reads nested types', () => {
  assert.deepEqual(parseArmId('/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/privateDnsZones/z/virtualNetworkLinks/l'), {
    subscription: 's', resourceGroup: 'rg', type: 'microsoft.network/privatednszones/virtualnetworklinks', name: 'l',
  });
});

test('declared externals connect by owned host; annotations attach, and stale ones warn', () => {
  const { graph } = demoGraph();
  const warnings = [
    ...applyExternals(graph, [{ name: 'Cloudflare', vendor: true, targets: ['demo-login.trafficmanager.net'] }]),
    ...applyAnnotations(graph, { 'agw-demo-prod': ['TLS ends here'], missing: ['old'] }),
  ];
  assert.ok(edgeStrings(graph).includes('Cloudflare -routes-to-> tm-demo-prod [declared]'));
  assert.deepEqual(graph.nodes.get('/subscriptions/00000000-0000-0000-0000-00000000aaaa/resourcegroups/rg-demo-prod/providers/microsoft.network/applicationgateways/agw-demo-prod').annotations, ['TLS ends here']);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /missing/, 'warnings must not repeat the annotation key');
});

test('a declared external\'s target may be a URL: its host is matched; a miss names no value', () => {
  const { graph } = demoGraph();
  const warnings = applyExternals(graph, [{ name: 'Edge-Demo', targets: ['https://DEMO-LOGIN.trafficmanager.net/', 'https://nothing-demo.example.net/x'] }]);
  assert.ok(edgeStrings(graph).includes('Edge-Demo -routes-to-> tm-demo-prod [declared]'));
  assert.deepEqual(warnings, ['declared external Edge-Demo: target 2 of 2 matches no node (use a resource name or a host name the scan found)']);
});
