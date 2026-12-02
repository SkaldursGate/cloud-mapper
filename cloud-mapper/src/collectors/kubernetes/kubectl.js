// Reads Kubernetes objects through kubectl. Read-only: only `get` is ever run, and Secrets and
// ConfigMaps are never requested (the canvas's read-only ServiceAccount cannot read them either).
//
// Sign-in, in this order:
//   1. CLOUD_MAPPER_KUBE_TOKEN set: a bearer token (a read-only ServiceAccount's). kubectl gets it
//      through a private temporary copy of the kubeconfig, never on its command line, which the
//      process list shows. The copy is removed when the scan ends, also on failure.
//   2. Otherwise the kubeconfig's own user entry.
// The kubeconfig is the env file's kubernetes.kubeconfig when set (the caller resolves it against
// the env file's folder), else KUBECONFIG or kubectl's default.

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CORE = [
  'services', 'endpoints', 'pods', 'persistentvolumeclaims', 'serviceaccounts', 'events',
  'deployments.apps', 'statefulsets.apps', 'daemonsets.apps', 'replicasets.apps', 'ingresses.networking.k8s.io',
];
// Cluster-scoped: a ServiceAccount bound only in its namespaces may not read these. Forbidden is
// skipped with a warning; any other failure still fails the scan.
const CLUSTER = ['ingressclasses.networking.k8s.io'];
// Custom resources: a cluster without the operator simply lacks the type.
const OPTIONAL = [
  'externalsecrets.external-secrets.io', 'secretstores.external-secrets.io',
  'secretproviderclasses.secrets-store.csi.x-k8s.io',
];
// Nodes are read for their names alone: a node is `<node pool VMSS>000000`, and kubectl output in
// logs names them, so they belong in the dictionary. An account without the right is skipped.
const OPTIONAL_CLUSTER = ['clustersecretstores.external-secrets.io', 'nodes'];

export const REQUESTED_RESOURCES = Object.freeze([...CORE, ...CLUSTER, ...OPTIONAL, ...OPTIONAL_CLUSTER]);
export const CLUSTER_SCOPED = Object.freeze([...CLUSTER, ...OPTIONAL_CLUSTER]);
export const TOKEN_VARIABLE = 'CLOUD_MAPPER_KUBE_TOKEN';

/** Whether kubectl's stderr says the API server answered 403 Forbidden. */
export const isForbidden = (stderr) => /\(Forbidden\)|\bis forbidden\b/.test(String(stderr ?? ''));

/**
 * Promisified execFile; injectable so tests never start kubectl.
 * @param {string[]} args
 * @param {Record<string, string>} [env] variables set for this kubectl only, over the inherited ones
 */
function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    execFile('kubectl', args, { env: { ...process.env, ...env }, maxBuffer: 512 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      // kubectl's stderr can name the cluster, a namespace or a user; report the exit code only, and
      // whether the API server said Forbidden (a yes/no, never the message).
      if (err?.code === 'ENOENT') reject(new Error('kubectl was not found on PATH'));
      else if (err) {
        reject(Object.assign(new Error(`kubectl exited with code ${err.code ?? 'unknown'}`), {
          kubectlCode: err.code, forbidden: isForbidden(stderr),
        }));
      } else resolve(stdout);
    });
  });
}

/**
 * The environment kubectl runs with for this config, and a cleanup that removes anything written.
 * @param {{ context?: string, kubeconfig?: string }} config kubeconfig already resolved to a path
 * @param {{ exec?: (args: string[], env?: Record<string, string>) => Promise<string>, token?: string }} [options]
 * @returns {Promise<{ env: Record<string, string>, cleanup: () => void }>}
 */
export async function prepareKubeAccess(config = {}, { exec = run, token = process.env[TOKEN_VARIABLE] } = {}) {
  const source = config.kubeconfig ? { KUBECONFIG: config.kubeconfig } : {};
  if (!token) return { env: source, cleanup: () => {} };

  // Only the one context, its cluster (certificate data inlined) and a user that is the token.
  const view = ['config', 'view', '--raw', '--flatten', '--minify', '-o', 'json', ...(config.context ? ['--context', config.context] : [])];
  let kubeconfig;
  try {
    kubeconfig = JSON.parse(await exec(view, source));
  } catch (e) {
    throw new Error(e.kubectlCode === undefined && !(e instanceof SyntaxError) ? e.message : 'the kubeconfig could not be read for the token sign-in');
  }
  if (!kubeconfig?.contexts?.length || !kubeconfig?.clusters?.length) throw new Error('the kubeconfig has no context to sign in to with the token');
  const user = 'cloud-mapper-token';
  const copy = {
    apiVersion: 'v1',
    kind: 'Config',
    clusters: kubeconfig.clusters,
    contexts: kubeconfig.contexts.map((c) => ({ name: c.name, context: { ...c.context, user } })),
    'current-context': kubeconfig['current-context'] ?? kubeconfig.contexts[0].name,
    users: [{ name: user, user: { token } }],
  };

  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-kube-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const file = join(dir, 'config');
    writeFileSync(file, `${JSON.stringify(copy)}\n`, { mode: 0o600 });
    // The discovery cache is named after the server; keep it in the same private folder.
    return { env: { KUBECONFIG: file, KUBECACHEDIR: join(dir, 'cache') }, cleanup };
  } catch {
    cleanup();
    throw new Error('the temporary kubeconfig for the token sign-in could not be written');
  }
}

/**
 * @param {{ context?: string, namespaces?: string[], kubeconfig?: string }} config namespaces default to all
 * @param {{ exec?: (args: string[], env?: Record<string, string>) => Promise<string>, token?: string }} [options]
 * @returns {Promise<{ items: object[], skipped: string[], forbidden: string[] }>} skipped: optional
 *   types the cluster lacks or the credentials may not read, and cluster-scoped types the account is
 *   forbidden; forbidden: those of them the API server answered 403 for
 */
export async function collectKubernetes(config = {}, { exec = run, token } = {}) {
  const access = await prepareKubeAccess(config, { exec, ...(token === undefined ? {} : { token }) });
  try {
    return await collect(config, (args) => exec(args, access.env));
  } finally {
    access.cleanup();
  }
}

async function collect(config, exec) {
  const base = config.context ? ['--context', config.context] : [];
  const scopes = config.namespaces?.length ? config.namespaces.map((ns) => ['-n', ns]) : [['--all-namespaces']];
  const get = async (resources, scope) => {
    const out = await exec([...base, 'get', resources.join(','), ...scope, '-o', 'json']);
    try {
      return JSON.parse(out).items ?? [];
    } catch {
      throw new Error('kubectl returned output that is not JSON');
    }
  };

  const items = [];
  const skipped = [];
  const forbidden = [];
  for (const scope of scopes) items.push(...await get(CORE, scope));
  for (const resource of CLUSTER) {
    try {
      items.push(...await get([resource], []));
    } catch (e) {
      if (!e.forbidden) throw e;
      skipped.push(resource);
      forbidden.push(resource);
    }
  }
  for (const resource of [...OPTIONAL, ...OPTIONAL_CLUSTER]) {
    const resourceScopes = OPTIONAL_CLUSTER.includes(resource) ? [[]] : scopes;
    try {
      for (const scope of resourceScopes) items.push(...await get([resource], scope));
    } catch (e) {
      if (e.kubectlCode === undefined) throw e;
      skipped.push(resource);
      if (e.forbidden) forbidden.push(resource);
    }
  }
  return { items, skipped, forbidden };
}
