// The provider-neutral vocabulary every collector maps its types onto.

export const KINDS = Object.freeze([
  'gateway', 'load-balancer', 'firewall', 'dns', 'traffic-manager', 'network', 'public-ip',
  'cluster', 'workload', 'service', 'secret-store', 'database', 'storage', 'identity',
  'log-sink', 'external',
]);

export const EVIDENCE = Object.freeze([
  'declared-by-api', 'ip-join', 'cidr-join', 'hostname-join', 'selector-join', 'controller-class-join', 'helm-values', 'declared',
]);

export const CONFIDENCE = Object.freeze(['high', 'medium', 'low']);

// Edge roles for trimming the planner's view (src/output/select.js).
// Flow edges carry a request; `reverse` means traffic runs against the edge's direction
// (a gateway is `exposed-via` its public IP, but requests arrive at the IP first).
export const FLOW_EDGES = Object.freeze({ 'routes-to': 'forward', 'exposed-via': 'reverse' });
// Dependency edges are what a node on a request path needs in order to serve it; they are
// followed transitively, so a workload's secret chain reaches the vault and the identity.
export const DEPENDENCY_EDGES = Object.freeze([
  'reads-secret-from', 'authenticates-as', 'runs-as', 'mounts', 'pulls-from', 'private-link-to', 'resolves-via',
]);
