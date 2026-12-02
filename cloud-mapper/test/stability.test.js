import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../src/graph/graph.js';
import { buildGraph, renderView } from '../src/scan.js';
import { readFixture } from './helpers.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;
const KEY = Buffer.alloc(32, 7);
const RELAY = { tokenize: 'relay' };

// The planner is called up to 3 times in a run; its view must be the same bytes each time so
// prompt caching covers it on attempts 2 and 3.

test('the same graph renders the same bytes, in both modes', () => {
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems });
  assert.equal(renderView(graph, meta, RELAY).view, renderView(graph, meta, RELAY).view);
  assert.equal(renderView(graph, meta, { tokenize: 'self', runKey: KEY }).view,
    renderView(graph, meta, { tokenize: 'self', runKey: KEY }).view);
});

test('a graph reloaded from graph.local.json renders the same bytes as the scan did', () => {
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems });
  const saved = JSON.parse(JSON.stringify({ meta, ...graph.toJSON() }));
  assert.equal(renderView(Graph.fromJSON(saved), saved.meta, RELAY).view, renderView(graph, meta, RELAY).view);
});

test('the order the APIs return things in does not change the view', () => {
  const a = buildGraph(env, { azureRows, k8sItems });
  const b = buildGraph(env, { azureRows: [...azureRows].reverse(), k8sItems: [...k8sItems].reverse() });
  assert.equal(renderView(b.graph, b.meta, RELAY).view, renderView(a.graph, a.meta, RELAY).view);
  assert.equal(renderView(b.graph, b.meta, { ...RELAY, view: 'all' }).view, renderView(a.graph, a.meta, { ...RELAY, view: 'all' }).view);
});

test('an EXPAND leaves the base view as an exact prefix and appends to it', () => {
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems });
  for (const tokenize of ['relay', 'self']) {
    const base = renderView(graph, meta, { tokenize, runKey: KEY }).view;
    const expanded = renderView(graph, meta, { tokenize, runKey: KEY, requests: 'EXPAND node=vnet-demo-prod depth=2' }).view;
    assert.ok(expanded.startsWith(base), `${tokenize}: the base view changed`);
    assert.match(expanded.slice(base.length), /^\n---\n\nExpansion: 1 EXPAND request\(s\) matched, 0 matched no node\.\n\nAdded nodes \(\d+\)/);
  }
});
