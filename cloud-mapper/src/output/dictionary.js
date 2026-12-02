// The redaction dictionary: every value the policy does not keep, with a label that says what
// it is without saying which. It goes to the relay's redact node (never to a model) so logs and
// the map share tokens, and it drives this tool's own tokenizer in `--tokenize self` mode.

import { labelFor, ipClass } from '../scrub/index.js';

// The relay redact field dictionarySegmentMinLength and scrub's option of that name: a dictionary
// value at least this long is also hidden inside a longer name (monitor-<cluster>-rule). Long enough
// that a short namespace or product name does not take parts of unrelated names.
export const DICTIONARY_SEGMENT_MIN_LENGTH = 8;

// Ordinary infrastructure words a resource may be named. As a whole value they identify nothing,
// and as tokens they cost the analyst meaning; a longer name holding one is still a name.
export const COMMON_WORDS = new Set([
  'api', 'app', 'apps', 'backend', 'cache', 'data', 'database', 'db', 'default', 'dev', 'dns',
  'egress', 'external', 'frontend', 'gateway', 'ingress', 'internal', 'logging', 'logs', 'main',
  'monitoring', 'network', 'prod', 'production', 'private', 'public', 'queue', 'redis', 'service',
  'services', 'shared', 'staging', 'storage', 'subnet', 'system', 'test', 'vlan', 'vnet', 'web', 'worker',
]);

// Fields whose label names the field, not the node: a resource group is a resource group
// whichever resource it was first seen on.
const FIELD_LABELS = {
  subscription: 'ID_SUBSCRIPTION',
  resourceId: 'ID_RESOURCE',
  resourceGroup: 'NAME_RESOURCE_GROUP',
  nodeResourceGroup: 'NAME_RESOURCE_GROUP',
  namespace: 'NAME_NAMESPACE',
  imageRepository: 'NAME_IMAGE',
  imageTag: 'NAME_IMAGE_TAG',
  imageRegistry: 'HOST_REGISTRY',
  tenantId: 'ID_TENANT',
};

// A changed field's label: by its field name when FIELD_LABELS has it (`containers[0].imageTag`),
// else by its class and the node's kind.
function changeLabel(path, cls, kind, value) {
  const name = path.slice(path.lastIndexOf('.') + 1);
  return FIELD_LABELS[name] ?? labelFor(cls, kind, value);
}

/**
 * @param {import('../graph/graph.js').Graph} graph
 * @param {{ actionFor: (cls: string) => string }} policy
 * @returns {Map<string, string>} value -> label; the first owner of a value names its label
 */
export function buildDictionary(graph, policy) {
  const dict = new Map();
  const seen = new Set();
  // The env file's readableNames: names the owner decided identify nothing (a public product's name).
  const readable = new Set((graph.readableNames ?? []).map((n) => n.toLowerCase()));
  const add = (value, label) => {
    const k = value.toLowerCase();
    if (!value || seen.has(k) || COMMON_WORDS.has(k) || readable.has(k)) return;
    seen.add(k);
    dict.set(value, label);
  };
  // Owners first, so a load balancer's IP is labelled IP_LOAD_BALANCER even where a gateway points at it.
  const nodes = [...graph.nodes.values()].sort((a, b) => ownerRank(b) - ownerRank(a));
  for (const n of nodes) {
    for (const a of n.attrs) {
      // An attribute's own label (a type spec's nameLabel) first, then the field's, then class and kind.
      if (policy.actionFor(a.class) !== 'keep') add(a.value, a.label ?? FIELD_LABELS[a.name] ?? labelFor(a.class, n.kind, a.value));
      // A path is shown; the segments that are names are hidden one by one (src/classify/path.js).
      if (policy.actionFor('internal-name') !== 'keep') for (const s of a.segments ?? []) add(s, 'NAME_PATH');
    }
  }
  // Changed values come after the graph's own, so a value the graph has keeps the graph's label.
  for (const c of graph.changes ?? []) {
    const kind = graph.nodes.get(c.node)?.kind ?? c.target?.kind ?? 'external';
    if (c.actor && policy.actionFor(c.actorClass ?? 'identifier') !== 'keep') add(c.actor, 'ID_ACTOR');
    if (c.target && policy.actionFor(c.target.nameClass) !== 'keep') add(c.target.name, labelFor(c.target.nameClass, kind, c.target.name));
    for (const f of c.fields) {
      if (!f.class || policy.actionFor(f.class) === 'keep') continue;
      for (const v of [f.before, f.after]) if (v) add(v, changeLabel(f.path ?? '', f.class, kind, v));
    }
  }
  for (const n of nodes) {
    for (const r of n.refs) {
      if (r.by === 'ip') {
        const cls = ipClass(r.value);
        if (policy.actionFor(cls) !== 'keep') add(r.value, labelFor(cls, 'external', r.value));
      } else if (r.by === 'host' && policy.actionFor('public-endpoint') !== 'keep') {
        add(r.value, labelFor('public-endpoint', 'external', r.value));
      } else if (r.by === 'ident' && policy.actionFor('identifier') !== 'keep') {
        add(r.value, labelFor('identifier', 'external', r.value));
      }
    }
  }
  // Last, so a value the map itself has keeps the map's label; code unit order, for stable output.
  if (policy.actionFor('internal-name') !== 'keep') {
    const generated = [...(graph.generatedNames ?? [])].sort((a, b) => (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
    for (const g of generated) add(g.value, g.label);
  }
  return dict;
}

function ownerRank(n) {
  return n.owns.ip.length + n.owns.host.length + n.owns.cidr.length + (n.owns.ident?.length ?? 0) > 0 ? 1 : 0;
}
