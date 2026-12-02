// One scan: collect, normalize, join, overlay (buildGraph), then render the outputs (renderView).
// `cloud-mapper view` re-renders a saved graph with renderView alone, for EXPAND requests.

import { Graph } from './graph/graph.js';
import { addAzureResources, kindForHost } from './collectors/azure/normalize.js';
import { addKubernetesObjects } from './collectors/kubernetes/normalize.js';
import { kubernetesRollouts } from './collectors/kubernetes/rollouts.js';
import { normalizeAzureChanges } from './collectors/azure/changes.js';
import { windowChanges, isoSeconds } from './changes.js';
import { parseSince } from './util/since.js';
import { resolveJoins } from './rules/joins.js';
import { applyExternals, applyAnnotations } from './overlays.js';
import { loadPolicy } from './classify/policy.js';
import { buildDictionary, DICTIONARY_SEGMENT_MIN_LENGTH } from './output/dictionary.js';
import { renderPlannerView } from './output/planner-view.js';
import { selectRequestPaths, expandSelection, resolveNodeRef, parseExpandRequests } from './output/select.js';
import { scrubText, dictionaryToJson, PLACEHOLDER_RE } from './scrub/index.js';
import { GENERATED_NAME_SUFFIXES } from './collectors/kubernetes/suffixes.js';
import { buildRenderDocument, renderMermaid } from './output/render-doc.js';
import { diffGraphs, renderDiffText, diffToJson } from './output/diff.js';
import { renderHtml } from './render/html.js';

/**
 * @typedef {{
 *   name: string, policy?: string,
 *   azure?: { scopes: { subscription: string, resourceGroups?: string[] }[] },
 *   kubernetes?: { cluster?: string, context?: string, namespaces?: string[] },
 *   externals?: object[], annotations?: Record<string, string[]>, readableNames?: string[],
 *   view?: { entrypoints?: string[] }
 * }} EnvConfig
 */

/**
 * @typedef {{ name: string, policy: string, unmapped: Record<string, number>, entrypoints?: string[], changesSince?: string, scannedAt?: string }} ScanMeta
 *   what a later `view` needs besides the graph; saved with it in graph.local.json
 */

/**
 * Builds the local graph from already-collected rows.
 * @param {EnvConfig} env
 * @param {{ azureRows?: object[], k8sItems?: object[], azureChanges?: object[], since?: string, now?: number }} input
 *   since: a change window such as 6h; without it no changes are read
 * @returns {{ graph: Graph, meta: ScanMeta, warnings: string[] }}
 */
export function buildGraph(env, { azureRows = [], k8sItems = [], azureChanges = [], since, now = Date.now() }) {
  const graph = new Graph();
  // Azure first, so Kubernetes objects attach to the scanned cluster resource.
  const azure = addAzureResources(azureRows, graph);
  const k8s = addKubernetesObjects(k8sItems, graph, { cluster: env.kubernetes?.cluster });
  resolveJoins(graph, { kindForHost });
  const warnings = [...applyExternals(graph, env.externals), ...applyAnnotations(graph, env.annotations)];
  if (env.readableNames !== undefined) {
    if (!Array.isArray(env.readableNames) || !env.readableNames.every((n) => typeof n === 'string' && n.trim())) {
      throw new Error('env readableNames must be a list of non-empty names');
    }
    graph.readableNames.push(...env.readableNames.map((n) => n.trim()));
  }
  graph.assignKeys();
  if (since) {
    const entries = [...normalizeAzureChanges(azureChanges, graph), ...kubernetesRollouts(k8sItems, graph)];
    graph.changes.push(...windowChanges(entries, { sinceMs: parseSince(since), now }));
  }
  const meta = {
    name: env.name, policy: env.policy ?? 'strict', unmapped: { ...azure.unmapped, ...k8s.unmapped },
    // When the snapshot was taken, for `diff`; never part of the planner view, which stays byte-stable.
    scannedAt: isoSeconds(now),
    ...(env.view?.entrypoints ? { entrypoints: env.view.entrypoints } : {}),
    ...(since ? { changesSince: since } : {}),
  };
  return { graph, meta, warnings };
}

/**
 * Renders the planner view of a graph, tokenizes it and checks it for leaks.
 * @param {Graph} graph
 * @param {ScanMeta} meta
 * @param {{
 *   view?: 'paths'|'all', requests?: string, tokenize?: 'self'|'relay', runKey?: Buffer, runId?: string,
 *   restore?: Record<string, string>
 * }} options requests: planner output holding EXPAND lines; restore: token -> value, used in self
 *   mode to read node references the planner wrote in tokens (the relay restores them itself)
 */
export function renderView(graph, meta, { view = 'paths', requests = '', tokenize = 'self', runKey, runId, restore = {} } = {}) {
  const policy = loadPolicy(meta.policy);
  // The dictionary covers the whole graph, not just the view, so the relay can redact logs about
  // any resource and an EXPAND later needs no new dictionary.
  const dict = buildDictionary(graph, policy);

  // The base view never depends on the requests, so it is the same bytes on every attempt.
  let selection;
  const base = view === 'paths' ? selectRequestPaths(graph, { entrypoints: meta.entrypoints }) : null;
  if (base) {
    const visible = new Set(base.ids);
    selection = { ids: base.ids, expanded: 0, unmatched: 0, entriesUnmatched: base.unresolved };
    for (const { ref, depth } of parseExpandRequests(requests)) {
      const node = resolveNodeRef(graph, ref.replace(PLACEHOLDER_RE, (t) => restore[t] ?? t));
      if (!node) { selection.unmatched += 1; continue; }
      expandSelection(graph, visible, node.id, depth);
      selection.expanded += 1;
    }
    selection.added = new Set([...visible].filter((id) => !base.ids.has(id)));
  }
  const plain = renderPlannerView(graph, policy, { envName: meta.name, unmapped: meta.unmapped, changesSince: meta.changesSince, selection });
  const { output, mapping } = emit(plain, dict, { tokenize, runKey, runId });
  return {
    dictionary: dictionaryToJson(dict),
    view: output,
    mapping,
    stats: stats(graph, dict, selection ? selection.ids.size + selection.added.size : graph.nodes.size),
  };
}

/**
 * The saved changes as a JSON timeline for other tools (a viewer, a timeline that merges Helm
 * and git history later). Nodes are named by key; a field the policy drops says only that it changed.
 * @param {Graph} graph
 * @param {ScanMeta} meta
 * @param {{ tokenize?: 'self'|'relay', runKey?: Buffer, runId?: string }} [options]
 */
export function renderChangesJson(graph, meta, { tokenize = 'self', runKey, runId } = {}) {
  const policy = loadPolicy(meta.policy);
  const dict = buildDictionary(graph, policy);
  const changes = graph.changes.map((c) => ({
    at: c.at,
    ...(c.atBound ? { atBound: c.atBound } : {}),
    node: c.node ? graph.nodes.get(c.node)?.key ?? null : null,
    ...(c.target ? { target: { name: c.target.name, providerType: c.target.providerType } } : {}),
    source: c.source,
    changeType: c.changeType,
    ...(c.actor ? { actor: c.actor } : {}),
    ...(c.client ? { client: c.client } : {}),
    fields: c.fields.map((f) => (f.class && policy.actionFor(f.class) !== 'drop'
      ? { path: f.path, ...(f.before !== undefined ? { before: f.before } : {}), ...(f.after !== undefined ? { after: f.after } : {}) }
      : { path: f.path, changed: true })),
  }));
  const plain = `${JSON.stringify({ environment: meta.name, since: meta.changesSince ?? null, changes }, null, 2)}\n`;
  const { output, mapping } = emit(plain, dict, { tokenize, runKey, runId });
  return { json: output, mapping, stats: stats(graph, dict, 0) };
}

/**
 * The map for a viewer: the render document (src/output/render-doc.js) as JSON, as the viewer page
 * with the document inside, or as a Mermaid flowchart. Tokenized and leak-checked like the view.
 * @param {Graph} graph
 * @param {ScanMeta} meta
 * @param {{ format?: 'json'|'html'|'mermaid', marks?: object[], against?: { graph: Graph, meta: ScanMeta },
 *   tokenize?: 'self'|'relay', runKey?: Buffer, runId?: string }} [options] against: an earlier
 *   snapshot of the same environment, to show what is new, changed or removed since
 */
export function renderMap(graph, meta, { format = 'html', marks = [], against, tokenize = 'self', runKey, runId } = {}) {
  const policy = loadPolicy(meta.policy);
  if (against && against.meta.name !== meta.name) throw new Error('the two scans are of different environments');
  const dict = against ? unionDictionary(graph, against.graph, policy) : buildDictionary(graph, policy);
  const since = against ? { diff: diffGraphs(against.graph, graph), older: against.graph, olderMeta: against.meta } : undefined;
  const doc = buildRenderDocument(graph, policy, meta, marks, since);
  const plain = format === 'mermaid' ? renderMermaid(doc) : `${JSON.stringify(doc, null, format === 'json' ? 2 : 0)}\n`;
  const { output } = emit(plain, dict, { tokenize, runKey, runId });
  return { output: format === 'html' ? renderHtml(output) : output, doc, dictionary: dict };
}

/**
 * Both graphs' dictionaries, the newer one's first: a value keeps the label it has now, and a
 * value only the older scan had (a deleted resource's name) is hidden too.
 */
function unionDictionary(newer, older, policy) {
  const dict = buildDictionary(newer, policy);
  const seen = new Set([...dict.keys()].map((v) => v.toLowerCase()));
  for (const [value, label] of buildDictionary(older, policy)) {
    if (!seen.has(value.toLowerCase())) { dict.set(value, label); seen.add(value.toLowerCase()); }
  }
  return dict;
}

/**
 * Two snapshots compared (src/output/diff.js), as text or JSON, tokenized with the newer scan's run
 * key so its tokens match that scan's view.
 * @param {{ graph: Graph, meta: ScanMeta }} older
 * @param {{ graph: Graph, meta: ScanMeta }} newer
 * @param {{ format?: 'text'|'json', tokenize?: 'self'|'relay', runKey?: Buffer, runId?: string }} [options]
 */
export function renderDiff(older, newer, { format = 'text', tokenize = 'self', runKey, runId } = {}) {
  if (older.meta.name !== newer.meta.name) throw new Error('the two scans are of different environments');
  const policy = loadPolicy(newer.meta.policy);
  const dict = unionDictionary(newer.graph, older.graph, policy);
  const d = diffGraphs(older.graph, newer.graph);
  const ctx = { older: older.graph, newer: newer.graph, olderMeta: older.meta, newerMeta: newer.meta, policy };
  const plain = format === 'json' ? `${JSON.stringify(diffToJson(d, ctx), null, 2)}\n` : renderDiffText(d, ctx);
  const { output, mapping } = emit(plain, dict, { tokenize, runKey, runId });
  return { output, mapping, diff: d, dictionary: dict };
}

// Tokenize in both modes: in relay mode the result is only a completeness check, proving every
// rendered sensitive value is in the dictionary the relay will receive. Both follow the relay
// recipe's redact rule, generated-name suffixes and names inside longer names included.
function emit(plain, dict, { tokenize, runKey, runId }) {
  const { text: tokenized, mapping } = scrubText(plain, dict, { key: runKey, runId }, { dictionarySuffixes: GENERATED_NAME_SUFFIXES, dictionarySegmentMinLength: DICTIONARY_SEGMENT_MIN_LENGTH });
  return tokenize === 'self' ? { output: tokenized, mapping: Object.fromEntries(mapping) } : { output: plain, mapping: undefined };
}

function stats(graph, dict, shown) {
  return {
    nodes: graph.nodes.size, shown, edges: graph.edges.length, suggestions: graph.suggestions.length,
    changes: graph.changes.length, dictionary: dict.size,
  };
}

/**
 * Builds the graph and every output from already-collected rows.
 * @param {EnvConfig} env
 * @param {{ azureRows?: object[], k8sItems?: object[], view?: 'paths'|'all', tokenize?: 'self'|'relay', runKey?: Buffer }} input
 */
export function buildScan(env, { azureRows = [], k8sItems = [], view = 'paths', tokenize = 'self', runKey }) {
  const { graph, meta, warnings } = buildGraph(env, { azureRows, k8sItems });
  return { graph, meta, warnings, unmapped: meta.unmapped, ...renderView(graph, meta, { view, tokenize, runKey }) };
}
