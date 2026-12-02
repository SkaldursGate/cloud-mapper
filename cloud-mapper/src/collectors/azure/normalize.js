// Turns Resource Graph rows into graph nodes and declared-by-api edges. IP and host references
// are left on the nodes for src/rules/joins.js, which runs after every collector.

import { readPath } from '../../util/path.js';
import { hostOf } from '../../util/host.js';
import { ipClass, isIpv4, isPrivateIpv4 } from '../../scrub/index.js';
import { pathClass, pathSegmentsOf } from '../../classify/path.js';
import { AZURE_TYPES, AZURE_LINK_TYPES, VENDOR_ZONE, HOST_KIND_SUFFIXES } from './types.js';

const SUBNET_TYPE = 'microsoft.network/virtualnetworks/subnets';


/** Resolves a spec class that depends on the value into a concrete field class. */
export function resolveClass(cls, value) {
  if (cls === 'ip') return ipClass(value);
  if (cls === 'host' || cls === 'url-host') return 'public-endpoint';
  if (cls === 'address') {
    if (value === '*' || value === '0.0.0.0/0' || /^[A-Za-z]+$/.test(value)) return 'safe'; // service tags
    const base = value.split('/')[0];
    return isIpv4(base) && isPrivateIpv4(base) ? 'private-address' : 'public-endpoint';
  }
  if (cls === 'cidr') return isPrivateIpv4(value.split('/')[0]) ? 'private-address' : 'public-endpoint';
  if (cls === 'path') return pathClass(value);
  return cls;
}

export function nameClass(spec, name) {
  if (spec.nameClass === 'vendor-zone-or-internal') return VENDOR_ZONE.test(name) ? 'safe' : 'internal-name';
  return 'internal-name';
}

/**
 * @param {object} raw a Resource Graph row, or a subnet object from a virtual network
 * @param {string} type lower-case provider type
 * @param {{ subscription?: string, resourceGroup?: string, parent?: string }} group
 */
function toNode(raw, type, group) {
  const spec = AZURE_TYPES[type];
  /** @type {import('../../graph/graph.js').GraphNode} */
  const node = {
    id: String(raw.id).toLowerCase(),
    key: raw.name,
    name: raw.name,
    kind: spec.kind,
    providerType: type,
    group,
    managed: 'own',
    attrs: [],
    owns: { ip: [], host: [], cidr: [], ident: [] },
    refs: [],
    annotations: [],
  };
  const add = (name, value, cls, extra = {}) => {
    const v = String(value);
    if (!node.attrs.some((a) => a.name === name && a.value === v)) node.attrs.push({ name, value: v, class: cls, ...extra });
  };
  add('name', raw.name, nameClass(spec, raw.name), spec.nameLabel ? { label: spec.nameLabel(String(raw.name)) } : {});
  add('resourceId', raw.id, 'identifier');
  if (group.subscription) add('subscription', group.subscription, 'identifier');
  if (group.resourceGroup) add('resourceGroup', group.resourceGroup, 'internal-name');
  if (raw.location) add('location', raw.location, 'safe');

  for (const a of spec.attrs ?? []) {
    for (const value of readPath(raw, a.path)) {
      const v = a.class === 'url-host' ? hostOf(String(value)) : String(value);
      if (v && a.class === 'path') add(a.as, v, 'safe', pathSegmentsOf(v));
      else if (v) add(a.as, v, resolveClass(a.class, v), a.label ? { label: a.label } : {});
    }
  }
  for (const o of spec.owns ?? []) {
    for (const value of readPath(raw, o.path)) {
      const type2 = o.type === 'url-host' ? 'host' : o.type;
      const v = o.type === 'url-host' ? hostOf(String(value)) : String(value).toLowerCase();
      if (!v) continue;
      (node.owns[type2] ??= []).push(v);
      // An ident is shown through the attr the spec lists for it; the rest are shown here.
      if (type2 !== 'ident') add(type2 === 'ip' ? 'ip' : type2 === 'host' ? 'host' : 'addressPrefix', v, resolveClass(type2, v));
    }
  }
  for (const r of spec.refs ?? []) {
    for (const value of readPath(raw, r.path)) {
      const by = r.by === 'url-host' ? 'host' : r.by;
      let v = r.by === 'url-host' ? hostOf(String(value)) : String(value).toLowerCase();
      if (r.resource) v = resourceIdOf(v);
      if (v) node.refs.push({ edge: r.edge, by, value: v });
    }
  }
  return node;
}

/** The top-level resource an ARM id is under: a load balancer's backend pool id -> the load balancer's. */
export function resourceIdOf(id) {
  const parts = String(id).split('/');
  const prov = parts.map((p) => p.toLowerCase()).lastIndexOf('providers');
  return prov >= 0 && parts.length > prov + 4 ? parts.slice(0, prov + 4).join('/') : String(id);
}

/** Name and type of an ARM id, for stubs of resources outside the scan's scope. */
export function parseArmId(id) {
  const parts = id.split('/').filter(Boolean);
  const lower = parts.map((p) => p.toLowerCase());
  const sub = lower.indexOf('subscriptions');
  const rg = lower.indexOf('resourcegroups');
  const prov = lower.lastIndexOf('providers');
  const tail = prov >= 0 ? parts.slice(prov + 1) : [];
  const typeParts = [tail[0], ...tail.slice(1).filter((_, i) => i % 2 === 0)].filter(Boolean);
  return {
    subscription: sub >= 0 ? parts[sub + 1] : undefined,
    resourceGroup: rg >= 0 ? parts[rg + 1] : undefined,
    type: typeParts.join('/').toLowerCase(),
    name: parts.at(-1) ?? id,
  };
}

/** Kind for a host that no scanned resource owns, or undefined when it is not recognisable. */
export function kindForHost(host) {
  return HOST_KIND_SUFFIXES.find(([re]) => re.test(host))?.[1];
}

/**
 * @param {object[]} rows Resource Graph rows (id, name, type, resourceGroup, subscriptionId, location, sku, kind, properties)
 * @param {import('../../graph/graph.js').Graph} graph
 * @returns {{ unmapped: Record<string, number> }}
 */
export function addAzureResources(rows, graph) {
  /** @type {Record<string, number>} */
  const unmapped = {};
  const links = [];

  for (const row of rows) {
    const type = String(row.type).toLowerCase();
    if (AZURE_LINK_TYPES[type]) { links.push({ row, spec: AZURE_LINK_TYPES[type] }); continue; }
    if (!AZURE_TYPES[type]) { unmapped[type] = (unmapped[type] ?? 0) + 1; continue; }
    const group = { subscription: row.subscriptionId, resourceGroup: row.resourceGroup };
    const node = graph.addNode(toNode(row, type, group));
    if (type === 'microsoft.network/virtualnetworks') {
      for (const subnet of row.properties?.subnets ?? []) {
        const s = graph.addNode(toNode(subnet, SUBNET_TYPE, { ...group, parent: row.name }));
        s.refs.push({ edge: 'part-of', by: 'id', value: node.id });
      }
    }
  }

  // Declared references by ARM id. A target outside the scope becomes an external stub.
  for (const node of [...graph.nodes.values()]) {
    for (const ref of node.refs.filter((r) => r.by === 'id')) {
      const target = graph.nodes.get(ref.value) ?? addStub(graph, ref.value);
      graph.addEdge({ from: node.id, to: target.id, type: ref.edge, evidence: 'declared-by-api', confidence: 'high' });
    }
  }
  for (const row of rows) {
    const spec = AZURE_TYPES[String(row.type).toLowerCase()];
    if (!spec?.groupRefs) continue;
    const from = graph.nodes.get(String(row.id).toLowerCase());
    for (const g of spec.groupRefs) {
      for (const rg of readPath(row, g.path).map((v) => String(v).toLowerCase())) {
        for (const target of graph.nodes.values()) {
          if (target.group.resourceGroup?.toLowerCase() === rg && !target.group.parent) {
            graph.addEdge({ from: from.id, to: target.id, type: g.edge, evidence: 'declared-by-api', confidence: 'high' });
          }
        }
      }
    }
  }
  for (const { row, spec } of links) {
    const id = String(row.id).toLowerCase();
    const parentId = id.slice(0, id.indexOf(spec.parentSegment));
    for (const targetId of readPath(row, spec.targetPath).map((v) => String(v).toLowerCase())) {
      const parent = graph.nodes.get(parentId) ?? addStub(graph, parentId);
      const target = graph.nodes.get(targetId) ?? addStub(graph, targetId);
      graph.addEdge({ from: parent.id, to: target.id, type: spec.edge, evidence: 'declared-by-api', confidence: 'high' });
    }
  }
  return { unmapped };
}

/** A node for a resource that is referenced but outside what the scan could read. */
export function addStub(graph, armId) {
  const { subscription, resourceGroup, type, name } = parseArmId(armId);
  const spec = AZURE_TYPES[type];
  const node = {
    id: armId.toLowerCase(), key: name, name, kind: spec?.kind ?? 'external', providerType: type || 'unknown',
    group: { subscription, resourceGroup }, managed: 'external',
    attrs: [
      { name: 'name', value: name, class: spec ? nameClass(spec, name) : 'internal-name' },
      { name: 'resourceId', value: armId, class: 'identifier' },
      ...(subscription ? [{ name: 'subscription', value: subscription, class: 'identifier' }] : []),
      ...(resourceGroup ? [{ name: 'resourceGroup', value: resourceGroup, class: 'internal-name' }] : []),
    ],
    owns: { ip: [], host: [], cidr: [] }, refs: [], annotations: ['outside the scan scope'],
  };
  return graph.addNode(node);
}
