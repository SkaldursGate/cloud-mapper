// Turns Resource Graph `resourcechanges` rows into provider-neutral change entries
// (src/changes.js) joined to graph nodes.
//
// Default deny, as for resources: a changed property's value is kept only when the target type's
// spec classifies that property (an attr, an owned address or a reference); otherwise the entry
// says the property changed, without values. Property paths are shown only up to the first
// segment that is not a plain identifier, because some keys are themselves ARM ids, and tag
// paths are reduced to `tags.*` since tag keys are free text.

import { hostOf } from '../../util/host.js';
import { AZURE_TYPES } from './types.js';
import { parseArmId, resolveClass, nameClass } from './normalize.js';
import { isoSeconds } from '../../changes.js';

// When the old and new value resolve to different classes (a service tag replaced by a CIDR),
// the field takes the stricter one, so neither value is shown less protected than it should be.
const STRICTNESS = ['safe', 'private-address', 'internal-name', 'public-endpoint', 'identifier', 'secret'];
const stricter = (a, b) => (STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b);

const SAFE_SEGMENT = /^[A-Za-z][A-Za-z0-9_]{0,80}(\[\d{1,4}\])?$/;
const CHANGE_TYPES = { create: 'create', update: 'update', delete: 'delete' };
// Microsoft's own vocabulary ("Azure Portal", "ARM Template", "Azure CLI"); anything else is dropped.
const CLIENT_TYPE = /^[A-Za-z][A-Za-z0-9 ._-]{0,40}$/;

/** `properties.pools[2].ip` -> `properties.pools[].ip`, the form type specs use. */
const specPath = (path) => path.replace(/\[\d+\]/g, '[]');

/** The spec class of a property path, or undefined when the spec does not classify it. */
function classFor(spec, path) {
  const p = specPath(path);
  const attr = spec?.attrs?.find((a) => a.path === p);
  if (attr) return attr.class;
  const own = spec?.owns?.find((o) => o.path === p);
  if (own) return own.type === 'ident' ? 'identifier' : own.type;
  const ref = spec?.refs?.find((r) => r.path === p);
  if (ref) return ref.by === 'id' ? 'identifier' : ref.by;
  return undefined;
}

/** A property path cut at its first segment that is not a plain identifier. */
export function displayPath(path) {
  const segments = String(path).split('.');
  if (segments[0] === 'tags') return 'tags.*';
  const safe = [];
  for (const s of segments) {
    if (!SAFE_SEGMENT.test(s)) return [...safe, '*'].join('.');
    safe.push(s);
  }
  return safe.join('.');
}

/** ISO time without zero milliseconds; the same instant always prints the same. */
export { isoSeconds };

// Actors that are the platform itself, not a person or an application: shown as they are.
const PLATFORM_ACTORS = new Set(['system']);

function fieldValue(cls, value) {
  if (value === undefined || value === null || typeof value === 'object') return undefined;
  const v = cls === 'url-host' ? hostOf(String(value)) : String(value);
  return v === '' ? undefined : v;
}

/**
 * @param {object[]} rows from collectResourceChanges
 * @param {import('../../graph/graph.js').Graph} graph
 * @returns {import('../../changes.js').ChangeEntry[]}
 */
export function normalizeAzureChanges(rows, graph) {
  return rows.map((row) => {
    const targetId = String(row.targetResourceId ?? '').toLowerCase();
    const { type, name } = parseArmId(String(row.targetResourceId ?? ''));
    const spec = AZURE_TYPES[type];
    const node = graph.nodes.get(targetId);
    const fields = new Map();
    for (const [path, change] of Object.entries(row.changes ?? {})) {
      const shown = displayPath(path);
      const cls = shown === path ? classFor(spec, path) : undefined;
      const before = cls ? fieldValue(cls, change?.previousValue) : undefined;
      const after = cls ? fieldValue(cls, change?.newValue) : undefined;
      const classes = [before, after].filter((v) => v !== undefined).map((v) => resolveClass(cls, v));
      const resolved = classes.length ? classes.reduce(stricter) : undefined;
      if (!fields.has(shown) || resolved) {
        fields.set(shown, { path: shown, ...(resolved ? { class: resolved, before, after } : {}) });
      }
    }
    const actor = String(row.changedBy ?? '');
    const client = String(row.clientType ?? '');
    return {
      at: isoSeconds(row.at),
      node: node ? node.id : null,
      ...(node ? {} : { target: { name, providerType: type || 'unknown', kind: spec?.kind ?? 'external', nameClass: spec ? nameClass(spec, name) : 'internal-name' } }),
      source: 'azure-resource-graph',
      changeType: CHANGE_TYPES[String(row.changeType).toLowerCase()] ?? 'update',
      ...(actor && actor !== 'Unspecified' ? { actor, ...(PLATFORM_ACTORS.has(actor.toLowerCase()) ? { actorClass: 'safe' } : {}) } : {}),
      ...(CLIENT_TYPE.test(client) && client !== 'Unspecified' ? { client } : {}),
      fields: [...fields.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    };
  });
}
