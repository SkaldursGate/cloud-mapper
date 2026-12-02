// The render document: the graph as a viewer draws it, with the scan's facts and an agent's MARK
// findings as separate layers. Built with real values; the caller tokenizes the serialized text
// and runs the leak guard over it, as for the planner view. Nodes are named by key; ids stay local.

import { FLOW_EDGES } from '../graph/kinds.js';
import { selectRequestPaths } from './select.js';
import { factsFor } from './facts.js';

export const RENDER_FORMAT = 'cloud-mapper-render/1';
const HIDDEN = new Set(['name', 'resourceId', 'subscription', 'resourceGroup']);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {import('../graph/graph.js').Graph} graph
 * @param {{ actionFor: (cls: string) => string, name: string }} policy
 * @param {{ name: string, entrypoints?: string[], changesSince?: string }} meta
 * @param {object[]} marks resolved marks (marks.jsonl), oldest first
 * @param {{ diff: object, older: import('../graph/graph.js').Graph, olderMeta: object }} [since] an
 *   earlier snapshot compared with this one (src/output/diff.js): nodes and edges say what is new
 *   or changed, and the document lists what was removed
 */
export function buildRenderDocument(graph, policy, meta, marks = [], since) {
  const key = (id) => graph.nodes.get(id)?.key ?? id;
  const sel = selectRequestPaths(graph, { entrypoints: meta.entrypoints });
  const inView = (id) => !sel || sel.ids.has(id);
  const marksOn = (match) => marks.filter(match).map(({ at, step, state, reason }) => ({ at, ...(step ? { step } : {}), state, ...(reason ? { reason } : {}) }));
  const changeCount = new Map();
  for (const c of graph.changes) if (c.node) changeCount.set(c.node, (changeCount.get(c.node) ?? 0) + 1);
  const shown = (values) => (values.some((v) => policy.actionFor(v.class) === 'drop') ? { hidden: true } : { values: values.map((v) => v.value) });
  const added = new Set(since?.diff.added ?? []);
  const changedBy = new Map((since?.diff.changed ?? []).map((c) => [c.id, c.fields]));
  const edgesAdded = new Set((since?.diff.edgesAdded ?? []).map((e) => `${e.from}|${e.type}|${e.to}`));
  const diffOf = (id) => {
    if (added.has(id)) return { diff: { status: 'added' } };
    const fields = changedBy.get(id);
    if (!fields) return {};
    return { diff: { status: 'changed', fields: fields.map((f) => (f.notesOnly ? { name: 'notes', kind: 'configuration', changed: true }
      : { name: f.name, kind: f.state ? 'health' : 'configuration', before: shown(f.before), after: shown(f.after) })) } };
  };

  const nodes = [...graph.nodes.values()].sort((a, b) => cmp(a.key, b.key)).map((n) => {
    const attrs = new Map();
    for (const a of n.attrs) {
      if (HIDDEN.has(a.name) || policy.actionFor(a.class) === 'drop') continue;
      attrs.set(a.name, [...new Set([...(attrs.get(a.name) ?? []), a.value])]);
    }
    const depth = sel?.depth.get(n.id);
    return {
      key: n.key, kind: n.kind, providerType: n.providerType,
      ...(n.managed === 'external' ? { external: true } : {}),
      ...(n.reach ? { reach: n.reach } : {}),
      inView: inView(n.id),
      ...(depth !== undefined ? { pathDepth: depth } : {}),
      ...(sel?.entries.includes(n.id) ? { entry: true } : {}),
      attrs: [...attrs].map(([name, vals]) => ({ name, values: vals })),
      notes: n.annotations,
      facts: factsFor(n),
      marks: marksOn((m) => m.node === n.id),
      ...(changeCount.get(n.id) ? { changes: changeCount.get(n.id) } : {}),
      ...diffOf(n.id),
    };
  });

  const edges = [...graph.edges].sort((a, b) => cmp(key(a.from), key(b.from)) || cmp(a.type, b.type) || cmp(key(a.to), key(b.to)))
    .map((e) => ({
      from: key(e.from), to: key(e.to), type: e.type, evidence: e.evidence, confidence: e.confidence,
      ...(FLOW_EDGES[e.type] ? { flow: FLOW_EDGES[e.type] } : {}),
      ...(edgesAdded.has(`${e.from}|${e.type}|${e.to}`) ? { diff: 'added' } : {}),
      marks: marksOn((m) => m.edge?.from === e.from && m.edge?.to === e.to),
    }));

  const unmatched = graph.suggestions.map((s) => ({ from: key(s.from), edge: s.edge, by: s.kind, value: s.value, ...(s.reverse ? { reverse: true } : {}) }))
    .sort((a, b) => cmp(a.from, b.from) || cmp(a.value, b.value));

  return {
    format: RENDER_FORMAT,
    environment: meta.name,
    policy: policy.name,
    ...(meta.changesSince ? { changesSince: meta.changesSince } : {}),
    counts: { nodes: nodes.length, inView: nodes.filter((n) => n.inView).length, marks: marks.length },
    ...(since ? { since: sinceSummary(since) } : {}),
    nodes, edges, unmatched,
  };
}

/** What the earlier snapshot had that this one does not, named as it was named then. */
function sinceSummary({ diff, older, olderMeta }) {
  const node = (id) => { const n = older.nodes.get(id); return { key: n.key, kind: n.kind, providerType: n.providerType }; };
  const key = (id) => older.nodes.get(id)?.key ?? id;
  return {
    scannedAt: olderMeta.scannedAt ?? null,
    counts: {
      added: diff.added.length, removed: diff.removed.length,
      configuration: diff.changed.filter((c) => c.fields.some((f) => !f.state)).length,
      health: diff.changed.filter((c) => c.fields.some((f) => f.state)).length,
      edgesAdded: diff.edgesAdded.length, edgesRemoved: diff.edgesRemoved.length,
    },
    removedNodes: diff.removed.map(node),
    removedEdges: diff.edgesRemoved.map((e) => ({ from: key(e.from), to: key(e.to), type: e.type })),
  };
}

/** Mermaid flowchart of the nodes in view (or all), for pasting into a ticket. Text is tokenized by the caller. */
export function renderMermaid(doc, { all = false } = {}) {
  const shown = doc.nodes.filter((n) => all || n.inView);
  const id = new Map(shown.map((n, i) => [n.key, `n${i}`]));
  const latest = (marks) => marks.at(-1)?.state;
  const esc = (s) => String(s).replace(/"/g, '#quot;');
  const lines = ['flowchart LR'];
  for (const n of shown) {
    const label = `${esc(n.key)}<br/><small>${esc(n.kind)}</small>`;
    lines.push(`  ${id.get(n.key)}${n.external ? `[/"${label}"/]` : `["${label}"]`}`);
  }
  for (const e of doc.edges) {
    if (!id.has(e.from) || !id.has(e.to)) continue;
    const arrow = e.confidence === 'high' ? '-->' : '-.->';
    lines.push(`  ${id.get(e.from)} ${arrow}|"${esc(e.type)}"| ${id.get(e.to)}`);
  }
  // Tokens hold brackets, so every label is quoted.
  doc.unmatched.filter((u) => id.has(u.from)).forEach((u, i) => {
    lines.push(`  u${i}(("?"))`, `  ${id.get(u.from)} -.-|"${esc(u.edge)}: ${esc(u.value)}"| u${i}`);
  });
  for (const state of ['broken', 'suspect', 'ok', 'checked']) {
    const ids = shown.filter((n) => latest(n.marks) === state).map((n) => id.get(n.key));
    if (ids.length) lines.push(`  class ${ids.join(',')} ${state}`);
  }
  lines.push('  classDef broken stroke:#d32f2f,stroke-width:3px', '  classDef suspect stroke:#ed8f03,stroke-width:3px',
    '  classDef ok stroke:#2e7d32,stroke-width:2px', '  classDef checked stroke:#607d8b,stroke-dasharray:3 3');
  return `${lines.join('\n')}\n`;
}
