// Recent changes: one timeline whatever the source (Azure Resource Graph, Kubernetes rollouts;
// later Helm revisions and git history). Collectors produce entries in this shape; the graph
// keeps them (graph.changes), the dictionary covers their values and the planner view shows them.

/**
 * @typedef {{ path: string, class?: string, before?: string, after?: string }} ChangeField
 *   class and values are present only when the source's type spec classifies the field
 * @typedef {{
 *   at: string, atBound?: 'after', node: string | null,
 *   target?: { name: string, providerType: string, kind: string, nameClass: string },
 *   source: string, changeType: 'create'|'update'|'delete'|'rollout'|'rollback',
 *   actor?: string, actorClass?: 'safe', client?: string, fields: ChangeField[]
 * }} ChangeEntry
 *   node: the graph node changed, or null with `target` when it is not in the graph (deleted, or
 *   a type not mapped); actor: who made it, an identifier unless actorClass says it is a platform
 *   actor; client: the tool used, from a fixed vocabulary; atBound 'after': the source does not
 *   record when it happened, only that it was after `at`
 */

/** An ISO timestamp cut to whole seconds, so every source writes times the same way. */
export const isoSeconds = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * Keeps the entries inside the window and orders them newest first, ties broken so the order
 * never depends on the order a source listed them in.
 * @param {ChangeEntry[]} entries
 * @param {{ sinceMs: number, now: number }} window
 */
export function windowChanges(entries, { sinceMs, now }) {
  const from = now - sinceMs;
  const key = (e) => `${e.source}|${e.node ?? e.target?.name ?? ''}|${e.changeType}|${JSON.stringify(e.fields)}`;
  return entries
    .filter((e) => Date.parse(e.at) >= from)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
