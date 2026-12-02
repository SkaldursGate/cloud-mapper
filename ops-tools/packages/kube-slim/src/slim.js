// Removes what Kubernetes adds on its own (bookkeeping metadata, default values, the projected
// service-account volume, healthy conditions) so what is left is what someone configured and
// what is wrong. Nothing is guessed: a value is dropped only when it equals the API default.

const DROP_META = ['managedFields', 'uid', 'resourceVersion', 'generation', 'selfLink'];
const DROP_ANNOTATIONS = ['kubectl.kubernetes.io/last-applied-configuration'];
const OK_CONDITIONS = new Set(['Available', 'Ready', 'Initialized', 'ContainersReady', 'PodScheduled', 'PodReadyToStartContainers', 'Progressing', 'Complete', 'Established', 'NamesAccepted']);
const BAD_WHEN_TRUE = new Set(['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable', 'Failed', 'ReplicaFailure', 'Stalled']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isApiAccess = (name) => typeof name === 'string' && name.startsWith('kube-api-access-');

function dropIfEqual(obj, defaults) {
  if (!isObj(obj)) return;
  for (const [k, v] of Object.entries(defaults)) {
    if (JSON.stringify(obj[k]) === JSON.stringify(v)) delete obj[k];
  }
}

function slimProbe(p) {
  if (!isObj(p)) return;
  dropIfEqual(p, { timeoutSeconds: 1, periodSeconds: 10, successThreshold: 1, failureThreshold: 3 });
  if (isObj(p.httpGet)) dropIfEqual(p.httpGet, { scheme: 'HTTP' });
}

function slimContainer(c) {
  dropIfEqual(c, { terminationMessagePath: '/dev/termination-log', terminationMessagePolicy: 'File', resources: {} });
  // IfNotPresent is the default unless the tag is :latest or absent.
  if (c.imagePullPolicy === 'IfNotPresent' && /:[^/]+$/.test(c.image ?? '') && !/:latest$/.test(c.image)) delete c.imagePullPolicy;
  if (c.imagePullPolicy === 'Always' && (/:latest$/.test(c.image ?? '') || !/:[^/]+$/.test(c.image ?? ''))) delete c.imagePullPolicy;
  for (const p of c.ports ?? []) dropIfEqual(p, { protocol: 'TCP' });
  if (Array.isArray(c.volumeMounts)) c.volumeMounts = c.volumeMounts.filter((m) => !isApiAccess(m.name));
  for (const k of ['livenessProbe', 'readinessProbe', 'startupProbe']) slimProbe(c[k]);
}

const DEFAULT_TOLERATIONS = new Set(['node.kubernetes.io/not-ready', 'node.kubernetes.io/unreachable']);

function slimPodSpec(spec) {
  if (!isObj(spec)) return;
  dropIfEqual(spec, {
    dnsPolicy: 'ClusterFirst', restartPolicy: 'Always', schedulerName: 'default-scheduler', securityContext: {},
    terminationGracePeriodSeconds: 30, enableServiceLinks: true, preemptionPolicy: 'PreemptLowerPriority', priority: 0,
  });
  if (spec.serviceAccount && spec.serviceAccount === spec.serviceAccountName) delete spec.serviceAccount;
  if (spec.serviceAccountName === 'default') delete spec.serviceAccountName;
  if (Array.isArray(spec.tolerations)) {
    spec.tolerations = spec.tolerations.filter((t) => !(DEFAULT_TOLERATIONS.has(t.key) && t.operator === 'Exists' && t.effect === 'NoExecute' && t.tolerationSeconds === 300));
  }
  if (Array.isArray(spec.volumes)) spec.volumes = spec.volumes.filter((v) => !isApiAccess(v.name));
  for (const c of [...(spec.containers ?? []), ...(spec.initContainers ?? [])]) slimContainer(c);
}

function slimConditions(status, keepAll) {
  if (!Array.isArray(status?.conditions) || keepAll) return;
  const ok = [];
  const other = [];
  for (const c of status.conditions) {
    const healthy = (OK_CONDITIONS.has(c.type) && c.status === 'True') || (BAD_WHEN_TRUE.has(c.type) && c.status === 'False');
    if (healthy) ok.push(c.type);
    else {
      const { lastProbeTime, lastHeartbeatTime, lastUpdateTime, ...rest } = c;
      other.push(rest);
    }
  }
  delete status.conditions;
  if (ok.length) status.conditionsOk = ok;
  if (other.length) status.conditions = other;
}

function stateSummary(state) {
  if (!isObj(state)) return state;
  const [kind, detail] = Object.entries(state)[0] ?? [];
  if (!kind) return undefined;
  const d = isObj(detail) ? detail : {};
  const keep = {};
  for (const k of ['reason', 'exitCode', 'signal', 'message', 'startedAt', 'finishedAt']) if (d[k] !== undefined) keep[k] = d[k];
  return { [kind]: keep };
}

function slimContainerStatuses(list) {
  if (!Array.isArray(list)) return list;
  return list.map((s) => {
    const out = { name: s.name, ready: s.ready, restartCount: s.restartCount, state: stateSummary(s.state) };
    const last = stateSummary(s.lastState);
    if (last && Object.keys(Object.values(last)[0]).length) out.lastState = last;
    if (s.started === false) out.started = false;
    return out;
  });
}

function slimStatus(obj, opts) {
  const s = obj.status;
  if (!isObj(s)) return;
  if (opts.rawStatus) return;
  slimConditions(s, false);
  for (const k of ['containerStatuses', 'initContainerStatuses', 'ephemeralContainerStatuses']) if (s[k]) s[k] = slimContainerStatuses(s[k]);
  if (Array.isArray(s.podIPs) && s.podIPs.length === 1 && s.podIPs[0].ip === s.podIP) delete s.podIPs;
  if (Array.isArray(s.hostIPs) && s.hostIPs.length === 1 && s.hostIPs[0].ip === s.hostIP) delete s.hostIPs;
  if (obj.kind === 'Node') {
    delete s.images;
    if (isObj(s.nodeInfo)) {
      const { machineID, systemUUID, bootID, ...info } = s.nodeInfo;
      s.nodeInfo = info;
    }
  }
}

function slimMetadata(meta) {
  if (!isObj(meta)) return;
  for (const k of DROP_META) delete meta[k];
  if (isObj(meta.annotations)) for (const a of DROP_ANNOTATIONS) delete meta.annotations[a];
  if (Array.isArray(meta.ownerReferences)) meta.ownerReferences = meta.ownerReferences.map((o) => `${o.kind}/${o.name}`);
  if (meta.creationTimestamp === null) delete meta.creationTimestamp;
}

function maskSecretData(obj) {
  for (const field of ['data', 'stringData']) {
    if (!isObj(obj[field])) continue;
    obj[field] = Object.fromEntries(Object.entries(obj[field]).map(([k, v]) => {
      const bytes = field === 'data' ? Buffer.from(String(v), 'base64').length : Buffer.byteLength(String(v));
      return [k, `<${bytes} bytes>`];
    }));
  }
}

function truncateStrings(v, max) {
  if (typeof v === 'string') return v.length > max ? `${v.slice(0, max)}…(+${v.length - max} chars)` : v;
  if (Array.isArray(v)) return v.map((x) => truncateStrings(x, max));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, truncateStrings(x, max)]));
  return v;
}

/** Remove nulls and empty containers, bottom-up. */
function prune(v) {
  if (Array.isArray(v)) {
    const out = v.map(prune).filter((x) => x !== undefined);
    return out.length ? out : undefined;
  }
  if (isObj(v)) {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      const p = prune(x);
      if (p !== undefined) out[k] = p;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return v === null ? undefined : v;
}

/**
 * @param {object} input one object
 * @param {{ rawStatus?: boolean, maxString?: number, keepSecrets?: false }} [opts]
 */
export function slimObject(input, opts = {}) {
  const obj = structuredClone(input);
  slimMetadata(obj.metadata);
  if (obj.kind === 'Secret') maskSecretData(obj);
  const spec = obj.spec;
  if (isObj(spec)) {
    if (obj.kind === 'Pod') slimPodSpec(spec);
    if (isObj(spec.template)) {
      slimMetadata(spec.template.metadata);
      slimPodSpec(spec.template.spec);
    }
    if (isObj(spec.jobTemplate?.spec?.template)) slimPodSpec(spec.jobTemplate.spec.template.spec);
    if (obj.kind === 'Deployment') {
      dropIfEqual(spec, { progressDeadlineSeconds: 600, revisionHistoryLimit: 10, strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: '25%', maxSurge: '25%' } } });
    }
    if (obj.kind === 'StatefulSet') {
      dropIfEqual(spec, {
        podManagementPolicy: 'OrderedReady', revisionHistoryLimit: 10,
        updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 0 } },
        persistentVolumeClaimRetentionPolicy: { whenDeleted: 'Retain', whenScaled: 'Retain' },
      });
    }
    if (obj.kind === 'DaemonSet') {
      dropIfEqual(spec, { revisionHistoryLimit: 10, updateStrategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 1, maxSurge: 0 } } });
    }
    if (obj.kind === 'Service') {
      dropIfEqual(spec, { sessionAffinity: 'None', ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack', internalTrafficPolicy: 'Cluster' });
      if (Array.isArray(spec.clusterIPs) && spec.clusterIPs.length === 1 && spec.clusterIPs[0] === spec.clusterIP) delete spec.clusterIPs;
      for (const p of spec.ports ?? []) dropIfEqual(p, { protocol: 'TCP' });
    }
  }
  slimStatus(obj, opts);
  return prune(truncateStrings(obj, opts.maxString ?? 2000)) ?? {};
}

/** Events are grouped by object and reason: one line each instead of one object per occurrence. */
export function slimEvents(events) {
  const groups = new Map();
  for (const e of events) {
    const io = e.involvedObject ?? e.regarding ?? {};
    const object = `${io.kind ?? '?'}/${io.name ?? '?'}`;
    const key = `${object}|${e.reason}|${e.type}`;
    const last = e.lastTimestamp ?? e.eventTime ?? e.series?.lastObservedTime ?? e.metadata?.creationTimestamp ?? null;
    const count = e.count ?? e.series?.count ?? 1;
    const g = groups.get(key);
    if (!g) groups.set(key, { object, type: e.type, reason: e.reason, count, last, message: e.message ?? e.note });
    else {
      g.count += count;
      if (last && (!g.last || last > g.last)) { g.last = last; g.message = e.message ?? e.note ?? g.message; }
    }
  }
  return [...groups.values()].sort((a, b) => (a.type === 'Warning' ? 0 : 1) - (b.type === 'Warning' ? 0 : 1) || String(b.last).localeCompare(String(a.last)));
}

/** A kubectl document: one object, a List, or an array. Events are summarized separately. */
export function slim(doc, opts = {}) {
  const items = Array.isArray(doc) ? doc : (doc?.kind?.endsWith('List') || Array.isArray(doc?.items)) ? doc.items ?? [] : [doc];
  const events = items.filter((i) => i?.kind === 'Event');
  const rest = items.filter((i) => i?.kind !== 'Event').map((i) => slimObject(i, opts));
  const out = {};
  if (rest.length === 1 && !events.length && !Array.isArray(doc) && !doc?.items) return rest[0];
  if (rest.length) out.items = rest;
  if (events.length) out.events = slimEvents(events);
  return out;
}
