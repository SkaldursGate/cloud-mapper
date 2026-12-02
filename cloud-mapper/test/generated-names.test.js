import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph, renderView } from '../src/scan.js';
import { Graph } from '../src/graph/graph.js';
import { dictionaryFromJson, scrubText } from '../src/scrub/index.js';
import { readFixture } from './helpers.js';

// Kubernetes builds pod, ReplicaSet and node names out of names the map hides. In logs a name
// inside one of them is not a whole word (a '-' or a digit is next to it), so only the whole
// generated name in the dictionary keeps it from reaching a model. Found in a live run.
const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const NODE = { apiVersion: 'v1', kind: 'Node', metadata: { name: 'aks-demopool-12345678-vmss000000' } };
const k8sItems = [...readFixture('k8s-demo.json').items, NODE];
const now = Date.parse('2026-11-26T10:00:00Z');

test('pod, ReplicaSet and node names are in the dictionary, never in the view', () => {
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems, now });
  const { dictionary, view } = renderView(graph, meta, { tokenize: 'relay' });
  assert.equal(dictionary['idp-runtime-7f9c5d6b8-aaaaa'], 'NAME_POD');
  assert.equal(dictionary['idp-admin-0'], 'NAME_POD');
  assert.equal(dictionary['idp-runtime-7f9c5d6b8'], 'NAME_REPLICA_SET');
  assert.equal(dictionary['idp-runtime-5c4b3a291'], 'NAME_REPLICA_SET');
  assert.equal(dictionary['aks-demopool-12345678-vmss000000'], 'NAME_NODE');
  for (const name of ['idp-runtime-7f9c5d6b8-aaaaa', 'idp-runtime-7f9c5d6b8', 'aks-demopool-12345678-vmss000000']) {
    assert.ok(!view.includes(name), 'generated names are for the dictionary only');
  }
  // A well-known namespace's pods identify nothing and stay readable in logs.
  assert.equal(dictionary['ingress-nginx-controller-6d5f8b7c9-qwert'], undefined);
  assert.equal(dictionary['ingress-nginx-controller-6d5f8b7c9'], undefined);
});

test('a log line about pods and nodes keeps none of the hidden names', () => {
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems, now });
  const dict = dictionaryFromJson(renderView(graph, meta, { tokenize: 'relay' }).dictionary);
  const log = 'Back-off restarting idp-runtime-7f9c5d6b8-aaaaa on aks-demopool-12345678-vmss000000; scaled idp-runtime-7f9c5d6b8 to 1; idp-admin-0 ready';
  const { text } = scrubText(log, dict, { key: Buffer.alloc(32, 7), runId: 'run-demo' });
  for (const hidden of ['idp-runtime', 'idp-admin', 'aks-demopool', 'vmss000000']) assert.ok(!text.includes(hidden), `${hidden} is gone`);
  assert.match(text, /\[NAME_POD_[0-9a-f]{8}\] on \[NAME_NODE_[0-9a-f]{8}\]/);
});

test('generated names survive graph.local.json, and an older graph without them still loads', () => {
  const { graph } = buildGraph(env, { azureRows, k8sItems, now });
  const again = Graph.fromJSON(JSON.parse(JSON.stringify(graph)));
  assert.deepEqual(again.generatedNames, graph.generatedNames);
  const { generatedNames, ...older } = JSON.parse(JSON.stringify(graph));
  assert.ok(generatedNames.length > 0);
  assert.deepEqual(Graph.fromJSON(older).generatedNames, []);
});

test('the map\'s own label wins over a generated one', () => {
  const { graph: g, meta } = buildGraph(env, { azureRows, k8sItems, now });
  g.generatedNames.push({ value: 'idp-runtime', label: 'NAME_POD' });
  const { dictionary } = renderView(g, meta, { tokenize: 'relay' });
  assert.notEqual(dictionary['idp-runtime'], 'NAME_POD', 'the Deployment keeps its own label');
});
