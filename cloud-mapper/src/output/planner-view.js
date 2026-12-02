// The planner's view of the graph: a compact text adjacency list. Rendered with real values;
// tokenization happens afterwards over the whole text, by this tool or by the relay.
//
// With a selection (src/output/select.js) only those nodes are drawn; each one says how many of
// its edges lead to nodes not shown, so the planner knows where an EXPAND would add something.
// What EXPAND adds comes in its own section after the base view, which stays byte-identical
// across a run's attempts so prompt caching covers it. Everything here is sorted by plain code
// unit order (no locale, no insertion order), so the same graph always renders the same bytes.

const HIDDEN = new Set(['name', 'resourceId', 'subscription', 'resourceGroup']);
// Kubernetes kinds sit with their Azure counterparts: an Ingress next to the gateways, a
// ServiceAccount with the identities.
const KIND_ORDER = ['external', 'traffic-manager', 'public-ip', 'gateway', 'firewall', 'load-balancer', 'cluster',
  'workload', 'service', 'secret-store', 'storage', 'database', 'dns', 'identity', 'log-sink', 'network'];

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const MAX_CHANGES = 40;
const MAX_FIELDS = 12;

/**
 * @param {import('../graph/graph.js').Graph} graph
 * @param {{ actionFor: (cls: string) => string, name: string }} policy
 * @param {{ envName: string, unmapped?: Record<string, number>, changesSince?: string,
 *   selection?: { ids: Set<string>, added?: Set<string>, expanded?: number, unmatched?: number,
 *     entriesUnmatched?: number } }} meta
 *   selection: the base view's nodes (every node when omitted); added: nodes EXPAND requests
 *   brought in; expanded/unmatched: how many requests matched a node or none
 */
export function renderPlannerView(graph, policy, { envName, unmapped = {}, changesSince, selection }) {
  const keyOf = (id) => graph.nodes.get(id)?.key ?? id;
  const inBase = (id) => !selection || selection.ids.has(id);
  const baseNodes = sortNodes([...graph.nodes.values()].filter((n) => inBase(n.id)));

  const lines = [`Environment: ${envName}`, `Policy: ${policy.name}`];
  if (selection) {
    lines.push(`View: request paths, their dependencies and one hop around them; ${baseNodes.length} of ${graph.nodes.size} nodes.`,
      'Ask for more with a line "EXPAND node=<key> depth=<1-3>".');
    if (selection.entriesUnmatched) lines.push(`Declared entry points that matched no node: ${selection.entriesUnmatched}.`);
  }
  lines.push('', `Nodes (${baseNodes.length})`);
  renderNodes(lines, graph, policy, baseNodes, inBase);
  const baseEdges = sortEdges(graph, graph.edges.filter((e) => inBase(e.from) && inBase(e.to)));
  lines.push('', `Edges (${baseEdges.length})`);
  renderEdges(lines, keyOf, baseEdges);
  renderSuggestions(lines, graph, keyOf, inBase, 'Unmatched references');
  if (changesSince) renderChanges(lines, graph, policy, keyOf, changesSince);

  if (selection && baseNodes.length < graph.nodes.size) {
    const byKind = new Map();
    for (const n of graph.nodes.values()) if (!inBase(n.id)) byKind.set(n.kind, (byKind.get(n.kind) ?? 0) + 1);
    const list = [...byKind].sort((a, b) => KIND_ORDER.indexOf(a[0]) - KIND_ORDER.indexOf(b[0])).map(([k, c]) => `${k} x${c}`);
    lines.push('', `Not shown (${graph.nodes.size - baseNodes.length}): ${list.join(', ')}`);
  }
  const um = Object.entries(unmapped).sort((a, b) => cmp(a[0], b[0]));
  if (um.length) lines.push('', `Left out, type not mapped yet: ${um.map(([t, c]) => `${t} x${c}`).join(', ')}`);

  if (selection && (selection.expanded || selection.unmatched)) renderExpansion(lines, graph, policy, selection, keyOf);
  return `${lines.join('\n')}\n`;
}

function renderExpansion(lines, graph, policy, selection, keyOf) {
  const added = selection.added ?? new Set();
  const visible = (id) => selection.ids.has(id) || added.has(id);
  const nodes = sortNodes([...added].map((id) => graph.nodes.get(id)));
  lines.push('', '---', '',
    `Expansion: ${selection.expanded ?? 0} EXPAND request(s) matched, ${selection.unmatched ?? 0} matched no node.`,
    '', `Added nodes (${nodes.length})`);
  renderNodes(lines, graph, policy, nodes, visible);
  // Edges the base view did not draw, now that both ends are visible.
  const edges = sortEdges(graph, graph.edges.filter((e) =>
    visible(e.from) && visible(e.to) && !(selection.ids.has(e.from) && selection.ids.has(e.to))));
  lines.push('', `Added edges (${edges.length})`);
  renderEdges(lines, keyOf, edges);
  renderSuggestions(lines, graph, keyOf, (id) => added.has(id), 'Unmatched references from added nodes');
}

// Every change in the window, on shown and hidden nodes alike: a change is often the clue, and a
// hidden node can be expanded. Values appear only for fields the source's type spec classifies.
function renderChanges(lines, graph, policy, keyOf, since) {
  const entries = graph.changes;
  lines.push('', `Recent changes (last ${since}): ${entries.length}${entries.length > MAX_CHANGES ? `, newest ${MAX_CHANGES} shown` : ''}`);
  for (const c of entries.slice(0, MAX_CHANGES)) {
    const what = c.node ? keyOf(c.node) : `${c.target.name} (${c.target.providerType}, not in the graph)`;
    const by = [c.actor ? `by ${c.actor}` : '', c.client ? `via ${c.client}` : ''].filter(Boolean).join(' ');
    lines.push(`  ${c.atBound === 'after' ? 'after ' : ''}${c.at}  ${c.changeType}  ${what}${by ? `  ${by}` : ''}  [${c.source}]`);
    for (const f of c.fields.slice(0, MAX_FIELDS)) {
      const shown = f.class && policy.actionFor(f.class) !== 'drop';
      lines.push(`    ${f.path}: ${shown ? changeText(f) : 'changed'}`);
    }
    if (c.fields.length > MAX_FIELDS) lines.push(`    +${c.fields.length - MAX_FIELDS} more field(s)`);
  }
}

function changeText(f) {
  if (f.before === undefined) return f.after ?? '(none)';
  if (f.after === undefined) return `removed (was ${f.before})`;
  return `${f.before} -> ${f.after}`;
}

function sortNodes(nodes) {
  return nodes.sort((a, b) => (KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)) || cmp(a.key, b.key));
}

function sortEdges(graph, edges) {
  const k = (id) => graph.nodes.get(id)?.key ?? id;
  return edges.sort((a, b) => cmp(k(a.from), k(b.from)) || cmp(a.type, b.type) || cmp(k(a.to), k(b.to)));
}

/** @param {(id: string) => boolean} visible decides which edges count as leading out of view */
function renderNodes(lines, graph, policy, nodes, visible) {
  const outOfView = new Map();
  for (const e of graph.edges) {
    if (visible(e.from) && !visible(e.to)) outOfView.set(e.from, (outOfView.get(e.from) ?? 0) + 1);
    if (visible(e.to) && !visible(e.from)) outOfView.set(e.to, (outOfView.get(e.to) ?? 0) + 1);
  }
  for (const n of nodes) {
    const ext = n.managed === 'external' && n.kind !== 'external' ? ', external' : '';
    lines.push(`  ${n.key}  ${n.kind}${ext}  ${n.providerType}`);
    const attrs = new Map();
    for (const a of n.attrs) {
      if (HIDDEN.has(a.name) || policy.actionFor(a.class) === 'drop') continue;
      const list = attrs.get(a.name) ?? [];
      if (!list.includes(a.value)) list.push(a.value);
      attrs.set(a.name, list);
    }
    if (attrs.size) lines.push(`    ${[...attrs].map(([k, v]) => `${k}=${v.join(',')}`).join('  ')}`);
    for (const note of n.annotations) lines.push(`    note: ${note}`);
    if (outOfView.get(n.id)) lines.push(`    +${outOfView.get(n.id)} edge(s) to nodes not shown`);
  }
}

function renderEdges(lines, keyOf, edges) {
  for (const e of edges) lines.push(`  ${keyOf(e.from)} -${e.type}-> ${keyOf(e.to)}  [${e.evidence}, ${e.confidence}]`);
}

function renderSuggestions(lines, graph, keyOf, include, title) {
  const rows = graph.suggestions.filter((s) => include(s.from)).map((s) => {
    const [a, b] = s.reverse ? [s.value, keyOf(s.from)] : [keyOf(s.from), s.value];
    return `  ${a} -${s.edge}-> ${b}  [unmatched ${s.kind}]`;
  }).sort(cmp);
  if (!rows.length) return;
  lines.push('', `${title} (${rows.length}), candidates for declared externals`, ...rows);
}
