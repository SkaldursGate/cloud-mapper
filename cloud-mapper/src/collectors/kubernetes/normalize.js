// Turns Kubernetes objects (the items of `kubectl get -o json`) into graph nodes and edges.
//
// Edges this module resolves itself, because they need namespaces and labels: names of objects
// in the same namespace (an Ingress backend, a workload's PVC, ServiceAccount and Secrets), Service
// selectors to workloads, and ingress controllers to the Ingresses of their class. References by
// IP, host and client ID are left on the nodes for src/rules/joins.js, so a Service finds the Azure
// load balancer and a SecretStore finds the Key Vault.
//
// Pods, Endpoints and Events become facts on their owners (counts, restart totals, waiting
// reasons), never nodes: they are many, short-lived, and their names carry nothing the owner's
// name does not.

import { readPath } from '../../util/path.js';
import { hostOf } from '../../util/host.js';
import { ipClass } from '../../scrub/index.js';
import { K8S_TYPES, K8S_LOOKUP_TYPES, WELL_KNOWN_NAMESPACES, PUBLIC_REGISTRIES, VENDOR_REGISTRIES, isWellKnownObject } from './types.js';
import { isVersionTag } from './image-tag.js';
import { pathSegmentsOf } from '../../classify/path.js';

// A reason or condition from the API is kept only when it looks like one (CrashLoopBackOff,
// FailedMount); free text such as an event message can carry names and addresses.
const REASON = /^[A-Za-z]{1,64}$/;

/** `apps/v1` + `Deployment` -> `apps/deployment`; the core group is `core`. */
export function typeKey(apiVersion = '', kind = '') {
  const group = String(apiVersion).includes('/') ? String(apiVersion).split('/')[0] : 'core';
  return `${group}/${String(kind).toLowerCase()}`;
}

/** Splits an image reference into registry, repository and tag. */
export function parseImage(image) {
  const [path, digest] = String(image).split('@');
  const slash = path.indexOf('/');
  const first = slash >= 0 ? path.slice(0, slash) : '';
  const hasRegistry = /[.:]/.test(first) || first === 'localhost';
  const registry = hasRegistry ? first.toLowerCase() : 'docker.io';
  const rest = hasRegistry ? path.slice(slash + 1) : path;
  const colon = rest.lastIndexOf(':');
  return {
    registry,
    repository: colon >= 0 ? rest.slice(0, colon) : rest,
    tag: colon >= 0 ? rest.slice(colon + 1) : (digest ? '' : 'latest'),
  };
}

function resolveClass(cls, value) {
  if (cls === 'ip') return ipClass(value);
  if (cls === 'host' || cls === 'url-host') return 'public-endpoint';
  return cls;
}

const labelsMatch = (selector, labels) => {
  const entries = Object.entries(selector ?? {});
  return entries.length > 0 && entries.every(([k, v]) => labels?.[k] === v);
};

/**
 * @param {object[]} items Kubernetes objects with apiVersion, kind, metadata, spec, status
 * @param {import('../../graph/graph.js').Graph} graph
 * @param {{ cluster?: string }} [options] the cluster's name, matched against a scanned Azure cluster
 * @returns {{ unmapped: Record<string, number> }}
 */
export function addKubernetesObjects(items, graph, { cluster } = {}) {
  /** @type {Record<string, number>} */
  const unmapped = {};
  const lookups = { pods: [], endpoints: [], events: [], ingressClasses: [], replicaSets: [], nodes: [] };
  /** @type {{ node: object, obj: object, type: string, spec: object, ns: string }[]} */
  const mapped = [];

  for (const obj of items) {
    const type = typeKey(obj.apiVersion, obj.kind);
    if (K8S_LOOKUP_TYPES.has(type)) {
      if (type === 'core/pod') lookups.pods.push(obj);
      else if (type === 'core/endpoints') lookups.endpoints.push(obj);
      else if (type === 'networking.k8s.io/ingressclass') lookups.ingressClasses.push(obj);
      else if (type === 'apps/replicaset') lookups.replicaSets.push(obj);
      else if (type === 'core/node') lookups.nodes.push(obj);
      else lookups.events.push(obj);
      continue;
    }
    if (!K8S_TYPES[type]) { unmapped[type] = (unmapped[type] ?? 0) + 1; continue; }
    mapped.push({ obj, type, spec: K8S_TYPES[type], ns: obj.metadata?.namespace ?? '' });
  }
  addGeneratedNames(graph, lookups);
  if (!mapped.length) return { unmapped };

  const clusterNode = findOrAddCluster(graph, cluster);
  const index = new Map();
  const secretProviders = new Map();
  for (const m of mapped) {
    m.node = graph.addNode(toNode(m, clusterNode));
    index.set(`${m.type}|${m.spec.clusterScoped ? '' : m.ns}|${m.obj.metadata.name}`, m.node);
    for (const name of providedSecrets(m)) {
      const k = `${m.ns}|${name}`;
      secretProviders.set(k, [...(secretProviders.get(k) ?? []), m.node]);
    }
  }

  for (const m of mapped) {
    resolveLocal(graph, m, index, secretProviders);
    if (m.spec.kind === 'workload') {
      graph.addEdge({ from: m.node.id, to: clusterNode.id, type: 'runs-on', evidence: 'declared-by-api', confidence: 'high' });
    }
  }
  const workloads = mapped.filter((m) => m.spec.kind === 'workload');
  joinSelectors(graph, mapped, workloads);
  joinIngressControllers(graph, mapped, workloads, lookups.ingressClasses);
  const podOwner = foldPods(workloads, lookups.pods);
  foldEndpoints(mapped, lookups.endpoints);
  foldEvents(lookups.events, podOwner, index);
  return { unmapped };
}

/**
 * Names Kubernetes generates from names the map already hides: pods (`<deployment>-<hash>-<id>`),
 * ReplicaSets (`<deployment>-<hash>`) and nodes (`<node pool VMSS>000000`). They are never shown,
 * but logs and kubectl output carry them, and a name inside one is not a whole word there, so the
 * dictionary must hold the whole generated name. Well-known namespaces identify nothing.
 */
function addGeneratedNames(graph, lookups) {
  const own = (o) => !WELL_KNOWN_NAMESPACES.has(o.metadata?.namespace ?? '');
  const add = (objects, label) => {
    for (const o of objects) if (o.metadata?.name) graph.generatedNames.push({ value: String(o.metadata.name), label });
  };
  add(lookups.pods.filter(own), 'NAME_POD');
  add(lookups.replicaSets.filter(own), 'NAME_REPLICA_SET');
  add(lookups.nodes, 'NAME_NODE');
}

function findOrAddCluster(graph, name) {
  const wanted = name?.toLowerCase();
  const found = wanted && [...graph.nodes.values()].find((n) => n.kind === 'cluster' && n.name.toLowerCase() === wanted);
  if (found) return found;
  const label = name ?? 'kubernetes';
  return graph.addNode({
    id: `k8s-cluster:${label.toLowerCase()}`, key: label, name: label, kind: 'cluster', providerType: 'kubernetes/cluster',
    group: {}, managed: 'own',
    attrs: [{ name: 'name', value: label, class: name ? 'internal-name' : 'safe' }],
    owns: { ip: [], host: [], cidr: [], ident: [] }, refs: [], annotations: [],
  });
}

function toNode({ obj, type, spec, ns }, clusterNode) {
  const name = obj.metadata.name;
  const node = {
    id: `k8s:${clusterNode.id}/${ns}/${type}/${name}`.toLowerCase(),
    key: name, name, kind: spec.kind, providerType: type,
    group: ns ? { parent: ns } : {},
    managed: 'own', attrs: [], owns: { ip: [], host: [], cidr: [], ident: [] }, refs: [], annotations: [],
  };
  const add = (attr, value, cls, extra = {}) => {
    const v = String(value);
    if (v && !node.attrs.some((a) => a.name === attr && a.value === v)) node.attrs.push({ name: attr, value: v, class: cls, ...extra });
  };
  // A ClusterIP Service answers only inside the cluster: its callers are not in the graph, so it
  // has no traffic in, but it is not where a request enters either.
  if (type === 'core/service' && (obj.spec?.type ?? 'ClusterIP') === 'ClusterIP') node.reach = 'internal';
  add('name', name, isWellKnownObject(type, ns, name) ? 'safe' : 'internal-name');
  if (ns) add('namespace', ns, WELL_KNOWN_NAMESPACES.has(ns) ? 'safe' : 'internal-name');

  for (const a of spec.attrs ?? []) {
    for (const value of readPath(obj, a.path)) {
      const v = a.class === 'url-host' ? hostOf(String(value)) : String(value);
      if (a.class === 'path') add(a.as, v, 'safe', pathSegmentsOf(v));
      else add(a.as, v, resolveClass(a.class, v));
    }
  }
  if (node.attrs.some((a) => a.name === 'replicas') && !node.attrs.some((a) => a.name === 'readyReplicas')) {
    add('readyReplicas', 0, 'safe'); // the API omits a zero
  }
  for (const c of readPath(obj, 'status.conditions[]')) {
    if (!REASON.test(c.type ?? '') || !/^(True|False|Unknown)$/.test(c.status ?? '')) continue;
    add('condition', `${c.type}=${c.status}${REASON.test(c.reason ?? '') ? `(${c.reason})` : ''}`, 'safe');
  }
  for (const path of spec.images ?? []) {
    for (const image of readPath(obj, path)) {
      const { registry, repository, tag } = parseImage(image);
      const shared = PUBLIC_REGISTRIES.has(registry);
      add('imageRegistry', registry, shared ? 'safe' : 'public-endpoint');
      add('imageRepository', repository, VENDOR_REGISTRIES.has(registry) ? 'safe' : 'internal-name');
      if (tag) add('imageTag', tag, isVersionTag(tag) ? 'safe' : 'internal-name');
      if (!shared) node.refs.push({ edge: 'pulls-from', by: 'host', value: registry });
    }
  }
  for (const o of spec.owns ?? []) {
    for (const value of readPath(obj, o.path)) {
      const v = String(value).toLowerCase();
      if (!v || v === 'none') continue; // a headless Service has clusterIP "None"
      node.owns[o.type].push(v);
      if (o.type === 'ip') add('clusterIP', v, resolveClass('ip', v));
      if (o.type === 'host' && !node.attrs.some((a) => a.value === v)) add('host', v, 'public-endpoint');
    }
  }
  for (const r of spec.refs ?? []) {
    for (const value of readPath(obj, r.path)) {
      let v = r.by === 'url-host' ? hostOf(String(value)) : String(value).toLowerCase();
      if (r.format && v) v = r.format.replace('{}', v);
      if (v) node.refs.push({ edge: r.edge, by: r.by === 'url-host' ? 'host' : r.by, value: v, ...(r.reverse ? { reverse: true } : {}) });
    }
  }
  return node;
}

function providedSecrets({ obj, spec }) {
  if (!spec.provides) return [];
  const names = readPath(obj, spec.provides.path).map(String);
  return names.length || !spec.provides.defaultToName ? names : [obj.metadata.name];
}

// Names of other objects. A name that resolves to nothing is reported by type, never by value:
// a workload whose PVC or ServiceAccount is gone is a finding in itself.
function resolveLocal(graph, { obj, spec, ns, node }, index, secretProviders) {
  for (const ref of spec.local ?? []) {
    const wantedKind = ref.kindPath ? String(readPath(obj, ref.kindPath)[0] ?? '').toLowerCase() : '';
    for (const name of new Set(readPath(obj, ref.path).map(String))) {
      if (ref.to === 'secret') {
        // A Secret nothing here provides is an ordinary Secret, which this tool does not read.
        for (const p of secretProviders.get(`${ns}|${name}`) ?? []) {
          graph.addEdge({ from: node.id, to: p.id, type: ref.edge, evidence: 'declared-by-api', confidence: 'high' });
        }
        continue;
      }
      const types = wantedKind ? ref.to.filter((t) => t.endsWith(`/${wantedKind}`)) : ref.to;
      const target = types.map((t) => index.get(`${t}|${K8S_TYPES[t].clusterScoped ? '' : ns}|${name}`)).find(Boolean);
      if (target) {
        graph.addEdge({ from: node.id, to: target.id, type: ref.edge, evidence: 'declared-by-api', confidence: 'high' });
      } else {
        const note = `names a ${(types[0] ?? ref.to[0]).split('/').pop()} that was not found`;
        if (!node.annotations.includes(note)) node.annotations.push(note);
      }
    }
  }
}

function joinSelectors(graph, mapped, workloads) {
  for (const m of mapped.filter((x) => x.spec.selector)) {
    const selector = readPath(m.obj, m.spec.selector)[0];
    if (!selector || !Object.keys(selector).length) continue; // no selector: endpoints are managed by hand
    const hits = workloads.filter((w) => w.ns === m.ns && labelsMatch(selector, readPath(w.obj, w.spec.podLabels)[0]));
    for (const w of hits) {
      graph.addEdge({ from: m.node.id, to: w.node.id, type: 'routes-to', evidence: 'selector-join', confidence: 'high' });
    }
    if (!hits.length) m.node.annotations.push('selector matches no workload');
  }
}

// An ingress controller serves the Ingresses of its class. The controller is found by the
// --controller-class or --ingress-class flag on its containers, so the link is medium confidence.
function joinIngressControllers(graph, mapped, workloads, ingressClasses) {
  const controllerOf = new Map(ingressClasses.map((c) => [c.metadata?.name, c.spec?.controller]));
  const defaultClass = ingressClasses.find((c) =>
    c.metadata?.annotations?.['ingressclass.kubernetes.io/is-default-class'] === 'true')?.metadata?.name;
  const argsOf = new Map(workloads.map((w) => [w, [
    ...readPath(w.obj, 'spec.template.spec.containers[].args[]'),
    ...readPath(w.obj, 'spec.template.spec.containers[].command[]'),
  ].map(String)]));

  for (const m of mapped.filter((x) => x.type === 'networking.k8s.io/ingress')) {
    const cls = m.obj.spec?.ingressClassName ?? m.obj.metadata?.annotations?.['kubernetes.io/ingress.class'] ?? defaultClass;
    if (!cls) continue;
    const controller = controllerOf.get(cls);
    const wanted = new Set([`--ingress-class=${cls}`, ...(controller ? [`--controller-class=${controller}`] : [])]);
    for (const w of workloads) {
      if (argsOf.get(w).some((a) => wanted.has(a))) {
        graph.addEdge({ from: w.node.id, to: m.node.id, type: 'routes-to', evidence: 'controller-class-join', confidence: 'medium' });
      }
    }
  }
}

// Reasons in name order, so the view does not depend on the order the API listed objects in.
const byReason = (map) => [...map].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/** @returns {Map<string, object>} `ns|pod name` -> the workload node it belongs to */
function foldPods(workloads, pods) {
  const owner = new Map();
  for (const w of workloads) {
    const selector = readPath(w.obj, w.spec.podSelector)[0];
    const mine = pods.filter((p) => (p.metadata?.namespace ?? '') === w.ns && labelsMatch(selector, p.metadata?.labels));
    if (!mine.length) continue;
    let ready = 0;
    let restarts = 0;
    const waiting = new Map();
    const terminated = new Map();
    const count = (map, reason) => { if (REASON.test(reason ?? '')) map.set(reason, (map.get(reason) ?? 0) + 1); };
    for (const p of mine) {
      owner.set(`${w.ns}|${p.metadata?.name}`, w.node);
      const statuses = readPath(p, 'status.containerStatuses[]');
      if (statuses.length && statuses.every((s) => s.ready === true)) ready += 1;
      for (const s of statuses) {
        restarts += Number(s.restartCount) || 0;
        count(waiting, s.state?.waiting?.reason);
        count(terminated, s.lastState?.terminated?.reason);
      }
    }
    const attrs = [
      ['pods', mine.length], ['podsReady', ready], ['restarts', restarts],
      ...byReason(waiting).map(([r, n]) => ['waiting', `${r} x${n}`]),
      ...byReason(terminated).map(([r, n]) => ['lastTerminated', `${r} x${n}`]),
    ];
    for (const [name, value] of attrs) w.node.attrs.push({ name, value: String(value), class: 'safe' });
  }
  return owner;
}

function foldEndpoints(mapped, endpoints) {
  for (const e of endpoints) {
    const svc = mapped.find((m) => m.type === 'core/service' && m.ns === (e.metadata?.namespace ?? '') && m.obj.metadata.name === e.metadata?.name);
    if (!svc) continue;
    const ready = readPath(e, 'subsets[].addresses[]').length;
    const notReady = readPath(e, 'subsets[].notReadyAddresses[]').length;
    svc.node.attrs.push({ name: 'endpointsReady', value: String(ready), class: 'safe' },
      { name: 'endpointsNotReady', value: String(notReady), class: 'safe' });
  }
}

// Warning events, counted by reason on the node they concern. The message is never kept.
function foldEvents(events, podOwner, index) {
  const tally = new Map();
  for (const e of events) {
    if (e.type !== 'Warning' || !REASON.test(e.reason ?? '')) continue;
    const about = e.involvedObject ?? e.regarding ?? {};
    const ns = about.namespace ?? e.metadata?.namespace ?? '';
    const node = about.kind === 'Pod'
      ? podOwner.get(`${ns}|${about.name}`)
      : index.get(`${typeKey(about.apiVersion, about.kind)}|${ns}|${about.name}`);
    if (!node) continue;
    const n = Number(e.series?.count ?? e.count ?? e.deprecatedCount ?? 1) || 1;
    const perNode = tally.get(node) ?? new Map();
    perNode.set(e.reason, (perNode.get(e.reason) ?? 0) + n);
    tally.set(node, perNode);
  }
  for (const [node, reasons] of tally) {
    for (const [reason, n] of byReason(reasons)) node.attrs.push({ name: 'warning', value: `${reason} x${n}`, class: 'safe' });
  }
}
