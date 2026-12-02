// MARK lines: how an agent tells the person watching what it found, node by node and edge by edge.
// Same shape as EXPAND, and like EXPAND written in tokens: the relay restores them before they
// reach this tool, or (self mode) this tool restores them from the scan's mapping.json.
//
//   MARK node=<key> state=broken|suspect|ok|checked [reason="..."]
//   MARK edge=<from key>-><to key> state=... [reason="..."]
//
// A mark is the agent's finding, never a fact: the render keeps it apart from what the scan saw.
// A line that names nothing in the graph is counted, never echoed.

import { resolveNodeRef } from './select.js';

export const MARK_STATES = Object.freeze(['broken', 'suspect', 'ok', 'checked']);
const MAX_REASON = 300;

const LINE = /^\s*MARK\s+(node|edge)=(?:"([^"]+)"|(\S+))\s+state=([a-z]+)(?:\s+reason="((?:[^"\\]|\\.)*)")?\s*$/;

/**
 * Reads MARK lines out of an agent's answer; other lines are ignored.
 * @returns {{ marks: { target: 'node'|'edge', ref: string, state: string, reason?: string }[], malformed: number }}
 *   malformed: lines that start with MARK but do not parse (an unknown state included)
 */
export function parseMarkLines(text) {
  const marks = [];
  let malformed = 0;
  for (const line of String(text).split(/\r?\n/)) {
    if (!/^\s*MARK\b/.test(line)) continue;
    const m = LINE.exec(line);
    if (!m || !MARK_STATES.includes(m[4])) { malformed += 1; continue; }
    const reason = m[5] === undefined ? undefined
      : m[5].replace(/\\(.)/g, '$1').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_REASON);
    marks.push({ target: m[1], ref: m[2] ?? m[3], state: m[4], ...(reason ? { reason } : {}) });
  }
  return { marks, malformed };
}

/**
 * Resolves parsed marks against the graph. Node references resolve as EXPAND's do (key, or a name
 * only one node has); an edge is `from->to` along an existing edge of any type.
 * @param {import('../graph/graph.js').Graph} graph
 * @param {ReturnType<typeof parseMarkLines>['marks']} marks
 * @param {{ restore?: (text: string) => string, at: string, step?: string }} options restore turns
 *   tokens back into values (self mode); at and step are recorded on every mark
 * @returns {{ resolved: object[], unmatched: number }} resolved: records for marks.jsonl, by node id
 */
export function resolveMarks(graph, marks, { restore = (t) => t, at, step }) {
  const resolved = [];
  let unmatched = 0;
  for (const m of marks) {
    const ref = restore(m.ref);
    const base = { at, ...(step ? { step } : {}), state: m.state, ...(m.reason ? { reason: restore(m.reason) } : {}) };
    if (m.target === 'node') {
      const node = resolveNodeRef(graph, ref);
      if (node) resolved.push({ node: node.id, ...base });
      else unmatched += 1;
      continue;
    }
    const at2 = ref.indexOf('->');
    const from = at2 > 0 ? resolveNodeRef(graph, ref.slice(0, at2)) : undefined;
    const to = at2 > 0 ? resolveNodeRef(graph, ref.slice(at2 + 2)) : undefined;
    const edge = from && to && graph.edges.find((e) => e.from === from.id && e.to === to.id);
    if (edge) resolved.push({ edge: { from: from.id, to: to.id }, ...base });
    else unmatched += 1;
  }
  return { resolved, unmatched };
}

/** marks.jsonl: one resolved mark per line, oldest first. */
export function readMarks(text) {
  return String(text ?? '').split('\n').filter((l) => l.trim()).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}
