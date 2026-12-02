// Generic cross-layer joins. A reference by IP or host is matched against what other nodes own,
// whatever collector produced them: an App Gateway backend IP finds the Kubernetes internal load
// balancer, an ExternalSecret's vault URL finds the Key Vault. Unmatched references become
// suggested externals; an unmatched host with a recognisable Azure suffix becomes a stub node.
// `ident` references match opaque identifiers a node owns, such as a managed identity's client ID
// named in a Kubernetes ServiceAccount annotation.

import { cidrContains, isIpv4 } from '../scrub/index.js';

/**
 * @param {import('../graph/graph.js').Graph} graph
 * @param {{ kindForHost?: (host: string) => string | undefined }} [options] provider knowledge
 *   of host suffixes, so an unmatched vault or storage host becomes a typed stub
 */
export function resolveJoins(graph, { kindForHost = () => undefined } = {}) {
  const byIp = new Map();
  const byHost = new Map();
  const byIdent = new Map();
  const subnets = [];
  for (const n of graph.nodes.values()) {
    for (const ip of n.owns.ip) push(byIp, ip, n);
    for (const host of n.owns.host) push(byHost, host, n);
    for (const ident of n.owns.ident ?? []) push(byIdent, ident, n);
    for (const cidr of n.owns.cidr) if (n.providerType.endsWith('/subnets')) subnets.push({ cidr, node: n });
  }

  for (const node of [...graph.nodes.values()]) {
    for (const ref of node.refs) {
      if (ref.by === 'ip') joinIp(graph, node, ref, byIp, subnets);
      if (ref.by === 'host') joinHost(graph, node, ref, byHost, kindForHost);
      if (ref.by === 'ident') joinIdent(graph, node, ref, byIdent);
    }
  }
}

/** Adds the edge a reference describes, turned around when the reference says so. */
function link(graph, node, ref, target, evidence, confidence) {
  const [from, to] = ref.reverse ? [target.id, node.id] : [node.id, target.id];
  graph.addEdge({ from, to, type: ref.edge, evidence, confidence, ...(evidence === 'ip-join' ? { via: [ref.value] } : {}) });
}

function suggest(graph, node, ref) {
  graph.suggestions.push({ kind: ref.by, value: ref.value, from: node.id, edge: ref.edge, ...(ref.reverse ? { reverse: true } : {}) });
}

function push(map, key, node) {
  const list = map.get(key) ?? [];
  if (!list.includes(node)) list.push(node);
  map.set(key, list);
}

function joinIp(graph, node, ref, byIp, subnets) {
  const owners = (byIp.get(ref.value) ?? []).filter((n) => n !== node);
  if (owners.length) {
    const confidence = owners.length === 1 ? 'high' : 'medium';
    for (const o of owners) link(graph, node, ref, o, 'ip-join', confidence);
    return;
  }
  // A reversed reference names where traffic comes from; a subnet is not a source, so no fallback.
  if (isIpv4(ref.value) && !ref.reverse) {
    // No owner: point at the narrowest subnet that contains the address.
    const containing = subnets.filter((s) => cidrContains(s.cidr, ref.value))
      .sort((a, b) => Number(b.cidr.split('/')[1]) - Number(a.cidr.split('/')[1]));
    if (containing.length) {
      link(graph, node, ref, containing[0].node, 'cidr-join', 'medium');
      return;
    }
  }
  suggest(graph, node, ref);
}

function joinHost(graph, node, ref, byHost, kindForHost) {
  const owners = (byHost.get(ref.value) ?? []).filter((n) => n !== node);
  if (owners.length) {
    const confidence = owners.length === 1 ? 'high' : 'medium';
    for (const o of owners) link(graph, node, ref, o, 'hostname-join', confidence);
    return;
  }
  const kind = kindForHost(ref.value);
  if (kind) {
    const id = `host:${ref.value}`;
    const stub = graph.nodes.get(id) ?? graph.addNode({
      id, key: ref.value, name: ref.value, kind, providerType: 'external-host', group: {}, managed: 'external',
      attrs: [{ name: 'name', value: ref.value, class: 'public-endpoint' }],
      owns: { ip: [], host: [ref.value], cidr: [] }, refs: [],
      annotations: ['referenced by host name; not in the scan scope'],
    });
    byHost.set(ref.value, [stub]);
    link(graph, node, ref, stub, 'hostname-join', 'high');
    return;
  }
  suggest(graph, node, ref);
}

function joinIdent(graph, node, ref, byIdent) {
  const owners = (byIdent.get(ref.value) ?? []).filter((n) => n !== node);
  const confidence = owners.length === 1 ? 'high' : 'medium';
  for (const o of owners) link(graph, node, ref, o, 'declared-by-api', confidence);
  if (!owners.length) suggest(graph, node, ref);
}
