// Which nodes the planner sees. The whole graph does not fit a prompt for long, so the default
// view is the request paths, the dependencies of everything on them, and one hop around the
// paths; the planner asks for more with `EXPAND node=<key> depth=<n>` lines.
//
// Request paths start at entry points (nodes with flow out and none in: a declared CDN, a
// public IP) and follow flow edges. Provider-neutral: only edge types and directions are used.

import { FLOW_EDGES, DEPENDENCY_EDGES } from '../graph/kinds.js';

export const MAX_EXPAND_DEPTH = 3;

/** Flow edges as { from, to, via } in the direction requests travel. */
function flowHops(graph) {
  return graph.edges.filter((e) => FLOW_EDGES[e.type]).map((e) => (FLOW_EDGES[e.type] === 'reverse'
    ? { from: e.to, to: e.from, via: e.via ?? [] } : { from: e.from, to: e.to, via: e.via ?? [] }));
}

// Where a request arrived at a node on an address, and some of the node's onward hops were joined
// on that same address (a load balancer frontend and the Service behind it), only those hops
// carry it. Hops joined on no address are always followed; if none matches, all are.
function onward(hops, arrivedOn) {
  if (!arrivedOn) return hops;
  const matching = hops.filter((h) => h.via.includes(arrivedOn));
  return matching.length ? [...matching, ...hops.filter((h) => !h.via.length)] : hops;
}

/**
 * Nodes on request paths from `entries`, each with its hop count from the nearest entry (breadth
 * first, so the first visit is the shortest). A walk state is a node and the address it was reached on.
 * @returns {Map<string, number>}
 */
function walkFlow(entries, out) {
  const depth = new Map(entries.map((id) => [id, 0]));
  const seen = new Set(entries.map((id) => `${id}|`));
  const queue = entries.map((id) => ({ id, on: '' }));
  while (queue.length) {
    const { id, on } = queue.shift();
    for (const h of onward(out.get(id) ?? [], on)) {
      for (const addr of h.via.length ? h.via : ['']) {
        const state = `${h.to}|${addr}`;
        if (seen.has(state)) continue;
        seen.add(state);
        if (!depth.has(h.to)) depth.set(h.to, depth.get(id) + 1);
        queue.push({ id: h.to, on: addr });
      }
    }
  }
  return depth;
}

/**
 * @param {import('../graph/graph.js').Graph} graph
 * @param {{ entrypoints?: string[] }} [options] node keys or names to start from instead of the
 *   detected entry points
 * @returns {{ ids: Set<string>, entries: string[], unresolved: number, depth: Map<string, number> } | null}
 *   null when the graph has no flow edges, so there is no path to trim to; depth: hops from an
 *   entry point, for the nodes on a request path only
 */
export function selectRequestPaths(graph, { entrypoints } = {}) {
  const hops = flowHops(graph);
  if (!hops.length) return null;
  const out = new Map();
  const hasIn = new Set();
  for (const h of hops) {
    out.set(h.from, [...(out.get(h.from) ?? []), h]);
    hasIn.add(h.to);
  }

  let unresolved = 0;
  let entries;
  if (entrypoints?.length) {
    entries = entrypoints.map((ref) => resolveNodeRef(graph, ref)?.id).filter((id) => {
      if (!id) unresolved += 1;
      return Boolean(id);
    });
  } else {
    const starts = [...out.keys()].filter((id) => !hasIn.has(id));
    entries = starts.filter((id) => graph.nodes.get(id)?.reach !== 'internal');
    if (!entries.length) entries = starts.length ? starts : [...out.keys()]; // only internal starts, or every flow node sits on a cycle
  }

  const depth = walkFlow(entries, out);
  const path = [...depth.keys()];
  const deps = walk(path, (id) => graph.edges
    .filter((e) => e.from === id && DEPENDENCY_EDGES.includes(e.type)).map((e) => e.to));
  const ids = new Set([...path, ...deps]);
  for (const id of path) for (const n of neighbours(graph, id)) ids.add(n);
  return { ids, entries, unresolved, depth };
}

/** Adds every node within `depth` edges of `id`, in either direction. */
export function expandSelection(graph, ids, id, depth = 1) {
  let frontier = [id];
  ids.add(id);
  for (let d = 0; d < Math.min(Math.max(depth, 1), MAX_EXPAND_DEPTH); d += 1) {
    const next = [];
    for (const f of frontier) for (const n of neighbours(graph, f)) if (!ids.has(n)) { ids.add(n); next.push(n); }
    frontier = next;
  }
  return ids;
}

/** A node by key, or by name when only one node has it; case-insensitive. */
export function resolveNodeRef(graph, ref) {
  const r = String(ref).toLowerCase();
  const nodes = [...graph.nodes.values()];
  const byKey = nodes.filter((n) => n.key.toLowerCase() === r);
  if (byKey.length === 1) return byKey[0];
  const byName = nodes.filter((n) => n.name.toLowerCase() === r);
  return byName.length === 1 ? byName[0] : undefined;
}

/**
 * Reads `EXPAND node=<ref> [depth=<n>]` lines out of a planner's answer; other lines are ignored.
 * The ref may be quoted. @returns {{ ref: string, depth: number }[]}
 */
export function parseExpandRequests(text) {
  const re = /^\s*EXPAND\s+node=(?:"([^"]+)"|(\S+))(?:\s+depth=(\d+))?\s*$/gm;
  return [...String(text).matchAll(re)].map((m) => ({
    ref: m[1] ?? m[2],
    depth: Math.min(Math.max(Number(m[3] ?? 1), 1), MAX_EXPAND_DEPTH),
  }));
}

function walk(start, next) {
  const seen = new Set(start);
  const queue = [...start];
  while (queue.length) {
    for (const n of next(queue.shift())) if (!seen.has(n)) { seen.add(n); queue.push(n); }
  }
  return seen;
}

function neighbours(graph, id) {
  const out = [];
  for (const e of graph.edges) {
    if (e.from === id) out.push(e.to);
    else if (e.to === id) out.push(e.from);
  }
  return out;
}
