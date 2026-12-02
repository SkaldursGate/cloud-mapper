// Kubernetes object types the collector understands, as data. A type key is `<api group>/<kind>`
// in lower case, with `core` for the core group. Anything not listed here is counted as unmapped.
//
// Secrets and ConfigMaps are never read: the collector does not request them (kubectl.js), and
// no spec below maps them. Pods, Endpoints and Events are folded into the nodes they belong to
// (normalize.js) instead of becoming nodes of their own.
//
// attrs     fields to keep, with a class as in the Azure specs (src/collectors/azure/types.js);
//           `path` may be an array of segments for keys with dots (annotations).
// owns      values this object is reachable at or known by (ip, host, ident).
// refs      values this object points at, joined across collectors by ip, host, url-host or
//           ident; `format` builds the value from a template, `reverse` turns the edge around.
// local     names of objects in the same namespace (or cluster-scoped ones), resolved here:
//           `to` lists the type keys it may name, or 'secret' for whatever provides that Secret.
// provides  the Secret names this object creates (an ExternalSecret's target, a CSI sync).
// selector  a label selector that picks workloads by their pod template labels.

const POD = 'spec.template.spec';
const CONTAINERS = [`${POD}.containers[]`, `${POD}.initContainers[]`];
const EACH_CONTAINER = (tail) => CONTAINERS.map((c) => `${c}.${tail}`);

const WORKLOAD_ATTRS = [
  { path: 'spec.replicas', as: 'replicas', class: 'safe' },
  { path: 'status.readyReplicas', as: 'readyReplicas', class: 'safe' },
  { path: 'status.availableReplicas', as: 'availableReplicas', class: 'safe' },
  { path: 'status.updatedReplicas', as: 'updatedReplicas', class: 'safe' },
  { path: 'spec.strategy.type', as: 'strategy', class: 'safe' },
  { path: `${POD}.containers[].ports[].containerPort`, as: 'containerPort', class: 'safe' },
  { path: `${POD}.containers[].resources.limits.cpu`, as: 'cpuLimit', class: 'safe' },
  { path: `${POD}.containers[].resources.limits.memory`, as: 'memoryLimit', class: 'safe' },
  { path: `${POD}.containers[].readinessProbe.httpGet.path`, as: 'readinessPath', class: 'path' },
  { path: `${POD}.containers[].readinessProbe.httpGet.port`, as: 'readinessPort', class: 'safe' },
  { path: `${POD}.containers[].livenessProbe.httpGet.path`, as: 'livenessPath', class: 'path' },
];

const WORKLOAD = {
  kind: 'workload',
  attrs: WORKLOAD_ATTRS,
  images: EACH_CONTAINER('image'),
  podLabels: 'spec.template.metadata.labels',
  podSelector: 'spec.selector.matchLabels',
  local: [
    ...EACH_CONTAINER('env[].valueFrom.secretKeyRef.name').map((path) => ({ path, edge: 'reads-secret-from', to: 'secret' })),
    ...EACH_CONTAINER('envFrom[].secretRef.name').map((path) => ({ path, edge: 'reads-secret-from', to: 'secret' })),
    { path: `${POD}.volumes[].secret.secretName`, edge: 'reads-secret-from', to: 'secret' },
    { path: `${POD}.volumes[].csi.volumeAttributes.secretProviderClass`, edge: 'reads-secret-from', to: ['secrets-store.csi.x-k8s.io/secretproviderclass'] },
    { path: `${POD}.volumes[].persistentVolumeClaim.claimName`, edge: 'mounts', to: ['core/persistentvolumeclaim'] },
    { path: `${POD}.serviceAccountName`, edge: 'runs-as', to: ['core/serviceaccount'] },
  ],
};

const SECRET_STORE_REFS = [
  { path: 'spec.provider.azurekv.vaultUrl', edge: 'reads-secret-from', by: 'url-host' },
];
const SECRET_STORE = {
  kind: 'secret-store',
  attrs: [
    { path: 'spec.provider.azurekv.authType', as: 'authType', class: 'safe' },
    { path: 'spec.provider.azurekv.tenantId', as: 'tenantId', class: 'identifier' },
    { path: 'spec.provider.azurekv.vaultUrl', as: 'vaultHost', class: 'url-host' },
  ],
  refs: SECRET_STORE_REFS,
  local: [{ path: 'spec.provider.azurekv.serviceAccountRef.name', edge: 'authenticates-as', to: ['core/serviceaccount'] }],
};

/** @type {Record<string, object>} */
export const K8S_TYPES = {
  'core/service': {
    kind: 'service',
    attrs: [
      { path: 'spec.type', as: 'type', class: 'safe' },
      { path: 'spec.ports[].port', as: 'port', class: 'safe' },
      { path: 'spec.ports[].targetPort', as: 'targetPort', class: 'safe' },
      { path: 'spec.ports[].protocol', as: 'protocol', class: 'safe' },
      { path: ['metadata', 'annotations', 'service.beta.kubernetes.io/azure-load-balancer-internal'], as: 'internalLoadBalancer', class: 'safe' },
    ],
    owns: [{ path: 'spec.clusterIP', type: 'ip' }],
    // The cloud load balancer in front of the Service: traffic flows from it to the Service.
    refs: [
      { path: 'status.loadBalancer.ingress[].ip', edge: 'routes-to', by: 'ip', reverse: true },
      { path: 'spec.loadBalancerIP', edge: 'routes-to', by: 'ip', reverse: true },
    ],
    selector: 'spec.selector',
  },
  'networking.k8s.io/ingress': {
    kind: 'gateway',
    attrs: [
      { path: 'spec.ingressClassName', as: 'ingressClass', class: 'safe' },
      { path: 'spec.rules[].host', as: 'host', class: 'host' },
      { path: 'spec.rules[].http.paths[].path', as: 'path', class: 'path' },
      { path: 'spec.rules[].http.paths[].backend.service.port.number', as: 'backendPort', class: 'safe' },
      { path: 'spec.tls[].secretName', as: 'tlsSecret', class: 'internal-name' },
    ],
    owns: [{ path: 'spec.rules[].host', type: 'host' }],
    local: [
      { path: 'spec.rules[].http.paths[].backend.service.name', edge: 'routes-to', to: ['core/service'] },
      { path: 'spec.defaultBackend.service.name', edge: 'routes-to', to: ['core/service'] },
    ],
  },
  'apps/deployment': WORKLOAD,
  'apps/statefulset': WORKLOAD,
  'apps/daemonset': {
    ...WORKLOAD,
    attrs: [
      { path: 'status.desiredNumberScheduled', as: 'desired', class: 'safe' },
      { path: 'status.numberReady', as: 'ready', class: 'safe' },
      ...WORKLOAD_ATTRS.filter((a) => !/Replicas$|^replicas$|^strategy$/.test(a.as)),
    ],
  },
  'core/persistentvolumeclaim': {
    kind: 'storage',
    attrs: [
      { path: 'spec.storageClassName', as: 'storageClass', class: 'safe' },
      { path: 'spec.accessModes[]', as: 'accessMode', class: 'safe' },
      { path: 'status.phase', as: 'phase', class: 'safe' },
      { path: 'status.capacity.storage', as: 'capacity', class: 'safe' },
    ],
  },
  'core/serviceaccount': {
    kind: 'identity',
    attrs: [
      { path: ['metadata', 'annotations', 'azure.workload.identity/client-id'], as: 'clientId', class: 'identifier' },
      { path: ['metadata', 'annotations', 'azure.workload.identity/tenant-id'], as: 'tenantId', class: 'identifier' },
    ],
    refs: [{ path: ['metadata', 'annotations', 'azure.workload.identity/client-id'], edge: 'authenticates-as', by: 'ident' }],
  },
  'external-secrets.io/externalsecret': {
    kind: 'secret-store',
    attrs: [
      { path: 'spec.refreshInterval', as: 'refreshInterval', class: 'safe' },
      { path: 'spec.data[].remoteRef.key', as: 'remoteKey', class: 'internal-name' },
      { path: 'spec.dataFrom[].extract.key', as: 'remoteKey', class: 'internal-name' },
    ],
    provides: { path: 'spec.target.name', defaultToName: true },
    local: [{
      path: 'spec.secretStoreRef.name', kindPath: 'spec.secretStoreRef.kind', edge: 'reads-secret-from',
      to: ['external-secrets.io/secretstore', 'external-secrets.io/clustersecretstore'],
    }],
  },
  'external-secrets.io/secretstore': SECRET_STORE,
  'external-secrets.io/clustersecretstore': { ...SECRET_STORE, clusterScoped: true },
  'secrets-store.csi.x-k8s.io/secretproviderclass': {
    kind: 'secret-store',
    attrs: [
      { path: 'spec.provider', as: 'provider', class: 'safe' },
      { path: 'spec.parameters.usePodIdentity', as: 'usePodIdentity', class: 'safe' },
      { path: 'spec.parameters.useVMManagedIdentity', as: 'useVMManagedIdentity', class: 'safe' },
      { path: 'spec.parameters.tenantId', as: 'tenantId', class: 'identifier' },
      { path: 'spec.parameters.userAssignedIdentityID', as: 'clientId', class: 'identifier' },
      { path: 'spec.parameters.clientID', as: 'clientId', class: 'identifier' },
    ],
    provides: { path: 'spec.secretObjects[].secretName' },
    refs: [
      { path: 'spec.parameters.keyvaultName', format: '{}.vault.azure.net', edge: 'reads-secret-from', by: 'host' },
      { path: 'spec.parameters.userAssignedIdentityID', edge: 'authenticates-as', by: 'ident' },
      { path: 'spec.parameters.clientID', edge: 'authenticates-as', by: 'ident' },
    ],
  },
};

// Types read only to resolve something else; they never become nodes.
export const K8S_LOOKUP_TYPES = new Set([
  'networking.k8s.io/ingressclass', 'core/pod', 'core/endpoints', 'core/event', 'events.k8s.io/event',
  'apps/replicaset', // read for rollouts (rollouts.js)
  'core/node', // read for its name only (generated names, normalize.js)
]);

// Namespaces whose names identify nothing.
export const WELL_KNOWN_NAMESPACES = new Set([
  'default', 'kube-system', 'kube-public', 'kube-node-lease', 'ingress-nginx', 'cert-manager',
  'external-secrets', 'gatekeeper-system', 'calico-system', 'tigera-operator', 'monitoring',
]);

// Objects every cluster has under the same name: the name identifies nothing, and tokenizing it
// would also tokenize the words `kubernetes` and `default` wherever else they appear.
const WELL_KNOWN_OBJECTS = [
  { type: 'core/service', namespace: 'default', name: 'kubernetes' },
  { type: 'core/serviceaccount', name: 'default' },
];
export const isWellKnownObject = (type, namespace, name) => WELL_KNOWN_OBJECTS.some((o) =>
  o.type === type && o.name === name && (o.namespace === undefined || o.namespace === namespace));

// Shared public registries: the host identifies nothing, but a repository path can name an
// organisation (ghcr.io/<org>/...), so it is still tokenized.
export const PUBLIC_REGISTRIES = new Set([
  'docker.io', 'registry.k8s.io', 'k8s.gcr.io', 'mcr.microsoft.com', 'ghcr.io', 'quay.io', 'gcr.io', 'public.ecr.aws',
  'docker.elastic.co',
]);
// Registries only their vendor publishes to: the repository path is a product name, kept readable.
export const VENDOR_REGISTRIES = new Set(['registry.k8s.io', 'k8s.gcr.io', 'mcr.microsoft.com', 'docker.elastic.co']);
