import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildScan } from '../src/scan.js';
import { Graph } from '../src/graph/graph.js';
import { loadPolicy } from '../src/classify/policy.js';
import { buildDictionary } from '../src/output/dictionary.js';
import { renderPlannerView } from '../src/output/planner-view.js';
import { checkForLeaks } from '../src/scrub/index.js';
import { readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');

// Every sensitive value in the fixture, as a person would list them.
const SENSITIVE = [
  '00000000-0000-0000-0000-00000000aaaa', '00000000-0000-0000-0000-00000000cccc', 'rg-demo-prod', 'mc-demo-prod',
  'agw-demo-prod', 'pip-agw-demo-prod', '203.0.113.14', '203.0.113.20', '10.20.4.10', '10.20.1.4', '10.20.4.0/22',
  'login.demo-bank.example', 'legacy.demo-bank.example', 'kv-demo-mgmt.vault.azure.net', 'kv-customer-demo.vault.azure.net',
  'stdemoconfprod', 'psql-demo-prod', 'demo-login.trafficmanager.net', 'kubernetes-internal', 'snet-aks',
  '11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '198.51.100.0/24',
  'aks-dns-demo-1a2b3c4d.privatelink.swedencentral.azmk8s.io',
];

test('self mode: no sensitive fixture value survives into the view', () => {
  const { view } = buildScan(env, { azureRows, view: 'all', tokenize: 'self', runKey: Buffer.alloc(32, 1) });
  for (const v of SENSITIVE) assert.ok(!view.toLowerCase().includes(v.toLowerCase()), `leaked a ${v.length}-char value`);
  assert.match(view, /\[NAME_GATEWAY_[0-9a-f]{8}\] -routes-to-> \[NAME_LOAD_BALANCER_[0-9a-f]{8}\]  \[ip-join, high\]/);
});

test('self mode keeps safe facts readable', () => {
  const { view } = buildScan(env, { azureRows, view: 'all', tokenize: 'self' });
  for (const safe of ['WAF_v2', 'privatelink.postgres.database.azure.com', 'Cloudflare', 'probePath=/-/.well-known/openid-configuration', 'version=1.30.5']) {
    assert.ok(view.includes(safe), `expected ${safe} to stay readable`);
  }
});

test('relay mode: the view keeps real values and the dictionary covers every one of them', () => {
  const { view, dictionary } = buildScan(env, { azureRows, tokenize: 'relay' });
  assert.ok(view.includes('agw-demo-prod'));
  const keys = Object.keys(dictionary).map((k) => k.toLowerCase());
  for (const v of SENSITIVE) assert.ok(keys.includes(v.toLowerCase()), `dictionary misses a ${v.length}-char value`);
  assert.equal(dictionary['rg-demo-prod'], 'NAME_RESOURCE_GROUP');
  assert.equal(dictionary['10.20.4.10'], 'IP_LOAD_BALANCER', 'the owner of an IP names its label');
});

test('the dictionary is ordered longest value first, as the relay expects', () => {
  const lengths = Object.keys(buildScan(env, { azureRows }).dictionary).map((k) => k.length);
  assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a));
});

test('tokens differ between runs', () => {
  const a = buildScan(env, { azureRows, tokenize: 'self', runKey: Buffer.alloc(32, 1) }).view;
  const b = buildScan(env, { azureRows, tokenize: 'self', runKey: Buffer.alloc(32, 2) }).view;
  assert.notEqual(a, b);
});

test('a secret is dropped from the view but kept in the dictionary', () => {
  const graph = new Graph();
  graph.addNode({
    id: 'x', key: 'store1', name: 'store1', kind: 'storage', providerType: 't', group: {}, managed: 'own',
    attrs: [{ name: 'name', value: 'store1', class: 'internal-name' }, { name: 'accessKey', value: 'c2VjcmV0LWtleS12YWx1ZQ==', class: 'secret' }],
    owns: { ip: [], host: [], cidr: [] }, refs: [], annotations: [],
  });
  graph.assignKeys();
  const policy = loadPolicy('strict');
  const view = renderPlannerView(graph, policy, { envName: 't' });
  assert.ok(!view.includes('c2VjcmV0'));
  assert.equal(buildDictionary(graph, policy).get('c2VjcmV0LWtleS12YWx1ZQ=='), 'SECRET_STORAGE');
});

test('an unclassified field class is dropped by default', () => {
  assert.equal(loadPolicy('strict').actionFor('something-new'), 'drop');
});

test('the leak guard reports labels and counts, never the values', () => {
  const result = checkForLeaks('host agw-1 at 10.1.2.3, sub 12345678-1234-1234-1234-123456789abc', new Map([['agw-1', 'NAME_GATEWAY']]));
  assert.equal(result.ok, false);
  assert.deepEqual(result.leakedLabels, ['NAME_GATEWAY']);
  assert.deepEqual(result.patterns, { guid: 1, ipv4: 1 });
});
