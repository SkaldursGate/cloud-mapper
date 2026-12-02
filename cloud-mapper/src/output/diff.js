// Two snapshots (saved scans) compared: what is new, gone or different since the earlier one. Azure
// keeps resource changes for 14 days and records nothing for most Kubernetes objects; two saved
// scans say what differs between any two moments, deleted resources included.
//
// Node ids are stable across scans (ARM ids, cluster/namespace/type/name), so a node is the same
// node in both. Health and counts (ready replicas, restarts, events) change all the time, so they
// are reported apart from configuration, which is where a cause usually is.

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Attributes that describe a moment, not a setting. Provider-neutral names the type specs share.
export const STATE_ATTRS = new Set([
  'readyReplicas', 'availableReplicas', 'updatedReplicas', 'ready', 'pods', 'podsReady', 'restarts',
  'waiting', 'lastTerminated', 'warning', 'condition', 'endpointsReady', 'endpointsNotReady',
  'provisioning', 'power', 'state', 'status', 'monitorStatus', 'endpointStatus', 'phase', 'connection',
  'routingState', 'connectedClients', 'instances', 'nodeCount',
]);
// Never compared: identity of the node itself, or ids that only restate it.
const SKIP = new Set(['name', 'resourceId', 'subscription', 'resourceGroup']);

const valuesByName = (node) => {
  const map = new Map();
  for (const a of node.attrs) {
    if (SKIP.has(a.name)) continue;
    if (!map.has(a.name)) map.set(a.name, new Map());
    map.get(a.name).set(a.value, a.class);
  }
  return map;
};
const edgeKey = (e) => `${e.from}|${e.type}|${e.to}`;
const refKey = (s) => `${s.from}|${s.edge}|${s.kind}|${s.value}|${s.reverse ? 'r' : ''}`;

/**
 * @param {import('../graph/graph.js').Graph} older
 * @param {import('../graph/graph.js').Graph} newer
 * @returns {{
 *   added: string[], removed: string[],
 *   changed: { id: string, fields: { name: string, before: { value: string, class: string }[], after: { value: string, class: string }[], state: boolean }[] }[],
 *   edgesAdded: object[], edgesRemoved: object[], refsAdded: object[], refsRemoved: object[]
 * }} node ids; removed ids and removed edges' ends are in `older`, the rest in `newer`
 */
export function diffGraphs(older, newer) {
  const added = [...newer.nodes.keys()].filter((id) => !older.nodes.has(id)).sort(cmp);
  const removed = [...older.nodes.keys()].filter((id) => !newer.nodes.has(id)).sort(cmp);
  const changed = [];
  for (const id of [...newer.nodes.keys()].filter((i) => older.nodes.has(i)).sort(cmp)) {
    const a = valuesByName(older.nodes.get(id));
    const b = valuesByName(newer.nodes.get(id));
    const fields = [];
    for (const name of [...new Set([...a.keys(), ...b.keys()])].sort(cmp)) {
      const before = [...(a.get(name) ?? new Map())].map(([value, cls]) => ({ value, class: cls })).sort((x, y) => cmp(x.value, y.value));
      const after = [...(b.get(name) ?? new Map())].map(([value, cls]) => ({ value, class: cls })).sort((x, y) => cmp(x.value, y.value));
      if (before.map((v) => v.value).join('\n') === after.map((v) => v.value).join('\n')) continue;
      fields.push({ name, before, after, state: STATE_ATTRS.has(name) });
    }
    // A deleted resource that something still references comes back as a stub with the same id.
    const scope = (g) => (g.nodes.get(id).managed === 'external' ? 'outside the scan scope' : 'scanned');
    if (scope(older) !== scope(newer)) {
      fields.unshift({ name: 'scope', before: [{ value: scope(older), class: 'safe' }], after: [{ value: scope(newer), class: 'safe' }], state: false });
    }
    const notes = (g) => [...g.nodes.get(id).annotations].sort(cmp).join('\n');
    if (notes(older) !== notes(newer)) fields.push({ name: 'notes', before: [], after: [], state: false, notesOnly: true });
    if (fields.length) changed.push({ id, fields });
  }
  const oldEdges = new Map(older.edges.map((e) => [edgeKey(e), e]));
  const newEdges = new Map(newer.edges.map((e) => [edgeKey(e), e]));
  const oldRefs = new Map(older.suggestions.map((s) => [refKey(s), s]));
  const newRefs = new Map(newer.suggestions.map((s) => [refKey(s), s]));
  const only = (a, b) => [...a].filter(([k]) => !b.has(k)).sort((x, y) => cmp(x[0], y[0])).map(([, v]) => v);
  return {
    added, removed, changed,
    edgesAdded: only(newEdges, oldEdges), edgesRemoved: only(oldEdges, newEdges),
    refsAdded: only(newRefs, oldRefs), refsRemoved: only(oldRefs, newRefs),
  };
}

/**
 * The difference as text for a planner or a person; real values, tokenized by the caller.
 * @param {ReturnType<typeof diffGraphs>} d
 * @param {{ older: import('../graph/graph.js').Graph, newer: import('../graph/graph.js').Graph, olderMeta: object, newerMeta: object, policy: { actionFor: (c: string) => string } }} ctx
 */
export function renderDiffText(d, { older, newer, olderMeta, newerMeta, policy }) {
  const keyIn = (g) => (id) => g.nodes.get(id)?.key ?? id;
  const kNew = keyIn(newer);
  const kOld = keyIn(older);
  const node = (g, id) => g.nodes.get(id);
  const shown = (values) => values.map((v) => (policy.actionFor(v.class) === 'drop' ? null : v.value));
  const side = (values) => {
    if (!values.length) return '(none)';
    const s = shown(values);
    return s.includes(null) ? '(hidden)' : s.join(',');
  };
  const config = d.changed.map((c) => ({ ...c, fields: c.fields.filter((f) => !f.state) })).filter((c) => c.fields.length);
  const state = d.changed.map((c) => ({ ...c, fields: c.fields.filter((f) => f.state) })).filter((c) => c.fields.length);

  const lines = [
    `Environment: ${newerMeta.name}`,
    `Compared: the scan of ${olderMeta.scannedAt ?? 'an unknown time'} with the scan of ${newerMeta.scannedAt ?? 'an unknown time'}.`,
    `Nodes: ${d.added.length} added, ${d.removed.length} removed, ${config.length} with configuration changes, ${state.length} with health or count changes.`,
    `Edges: ${d.edgesAdded.length} added, ${d.edgesRemoved.length} removed. Unmatched references: ${d.refsAdded.length} new, ${d.refsRemoved.length} gone.`,
  ];
  const section = (title, rows, count = rows.length) => { if (rows.length) lines.push('', `${title} (${count})`, ...rows); };
  const nodeLine = (g, id) => { const n = node(g, id); return `  ${n.key}  ${n.kind}  ${n.providerType}`; };
  section('Added nodes', d.added.map((id) => nodeLine(newer, id)).sort(cmp));
  section('Removed nodes', d.removed.map((id) => nodeLine(older, id)).sort(cmp));
  const changeRows = (list) => list.map((c) => [`  ${kNew(c.id)}`, ...c.fields.map((f) => (f.notesOnly
    ? '    notes: changed' : `    ${f.name}: ${side(f.before)} -> ${side(f.after)}`))]).sort((a, b) => cmp(a[0], b[0])).flat();
  section('Configuration changed', changeRows(config), config.length);
  section('Health and counts changed', changeRows(state), state.length);
  const edgeLine = (k) => (e) => `  ${k(e.from)} -${e.type}-> ${k(e.to)}  [${e.evidence}, ${e.confidence}]`;
  section('Added edges', d.edgesAdded.map(edgeLine(kNew)).sort(cmp));
  section('Removed edges', d.edgesRemoved.map(edgeLine(kOld)).sort(cmp));
  const refLine = (k) => (s) => `  ${k(s.from)} -${s.edge}-> ${s.value}  [unmatched ${s.kind}]`;
  section('New unmatched references', d.refsAdded.map(refLine(kNew)).sort(cmp));
  section('Unmatched references gone', d.refsRemoved.map(refLine(kOld)).sort(cmp));
  if (!d.added.length && !d.removed.length && !d.changed.length && !d.edgesAdded.length && !d.edgesRemoved.length) {
    lines.push('', 'No differences in what the scans read.');
  }
  return `${lines.join('\n')}\n`;
}

/** The difference as JSON (keys, kinds, field values as shown), real values; tokenized by the caller. */
export function diffToJson(d, { older, newer, olderMeta, newerMeta, policy }) {
  const shownValues = (values) => (values.some((v) => policy.actionFor(v.class) === 'drop') ? { hidden: true } : { values: values.map((v) => v.value) });
  const ref = (g) => (id) => { const n = g.nodes.get(id); return { key: n.key, kind: n.kind, providerType: n.providerType }; };
  const edge = (g) => (e) => ({ from: g.nodes.get(e.from)?.key, to: g.nodes.get(e.to)?.key, type: e.type, evidence: e.evidence, confidence: e.confidence });
  return {
    environment: newerMeta.name,
    older: olderMeta.scannedAt ?? null,
    newer: newerMeta.scannedAt ?? null,
    added: d.added.map(ref(newer)),
    removed: d.removed.map(ref(older)),
    changed: d.changed.map((c) => ({
      key: newer.nodes.get(c.id).key,
      fields: c.fields.map((f) => (f.notesOnly ? { name: 'notes', kind: 'configuration', changed: true }
        : { name: f.name, kind: f.state ? 'health' : 'configuration', before: shownValues(f.before), after: shownValues(f.after) })),
    })),
    edgesAdded: d.edgesAdded.map(edge(newer)),
    edgesRemoved: d.edgesRemoved.map(edge(older)),
    refsAdded: d.refsAdded.map((s) => ({ from: newer.nodes.get(s.from)?.key, edge: s.edge, by: s.kind, value: s.value })),
    refsRemoved: d.refsRemoved.map((s) => ({ from: older.nodes.get(s.from)?.key, edge: s.edge, by: s.kind, value: s.value })),
  };
}
