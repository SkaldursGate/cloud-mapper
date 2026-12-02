// What a scan cannot see, supplied by people: declared externals and annotations.
// Both are matched by a node's name, key or owned host, and report what they could not match.

import { hostOf } from './util/host.js';

/** @param {import('./graph/graph.js').Graph} graph @param {string} ref */
function findNodes(graph, ref) {
  const r = ref.toLowerCase();
  return [...graph.nodes.values()].filter((n) =>
    n.name.toLowerCase() === r || n.key.toLowerCase() === r || n.owns.host.includes(r));
}

/**
 * @param {import('./graph/graph.js').Graph} graph
 * @param {{ name: string, kind?: string, vendor?: boolean, edge?: string, targets: string[], note?: string }[]} externals
 * @returns {string[]} warnings
 */
export function applyExternals(graph, externals = []) {
  const warnings = [];
  for (const ext of externals) {
    const node = graph.addNode({
      id: `declared:${ext.name.toLowerCase()}`, key: ext.name, name: ext.name, kind: ext.kind ?? 'external',
      providerType: 'declared', group: {}, managed: 'external',
      // A vendor's own name (Cloudflare) identifies nothing; anything else is treated as internal.
      attrs: [{ name: 'name', value: ext.name, class: ext.vendor ? 'safe' : 'internal-name' }],
      owns: { ip: [], host: [], cidr: [] }, refs: [], annotations: ext.note ? [ext.note] : [],
    });
    for (const [i, target] of (ext.targets ?? []).entries()) {
      // A URL is matched by its host, so https://<profile>.trafficmanager.net/ works as well.
      const ref = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? hostOf(target) || target : target;
      const hits = findNodes(graph, ref).filter((n) => n !== node);
      if (!hits.length) warnings.push(`declared external ${ext.name}: target ${i + 1} of ${ext.targets.length} matches no node (use a resource name or a host name the scan found)`);
      for (const t of hits) {
        graph.addEdge({ from: node.id, to: t.id, type: ext.edge ?? 'routes-to', evidence: 'declared', confidence: 'high' });
      }
    }
  }
  return warnings;
}

/**
 * @param {import('./graph/graph.js').Graph} graph
 * @param {Record<string, string[]>} annotations node name, key or host -> notes
 * @returns {string[]} warnings, one per annotation whose node is gone
 */
export function applyAnnotations(graph, annotations = {}) {
  const warnings = [];
  for (const [ref, notes] of Object.entries(annotations)) {
    const hits = findNodes(graph, ref);
    if (!hits.length) { warnings.push(`annotation with no matching node (${notes.length} note(s)); the resource may be gone or renamed`); continue; }
    for (const n of hits) n.annotations.push(...notes);
  }
  return warnings;
}
