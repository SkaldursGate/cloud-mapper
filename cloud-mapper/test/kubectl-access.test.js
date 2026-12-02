import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectKubernetes, isForbidden, prepareKubeAccess } from '../src/collectors/kubernetes/kubectl.js';
import { kubernetesConfig } from '../src/cli.js';

// Invented: documentation-range server, *-demo-* names, a token that is no token.
const TOKEN = 'demo-token-0000';
const SOURCE = {
  apiVersion: 'v1',
  kind: 'Config',
  clusters: [{ name: 'aks-demo-test', cluster: { server: 'https://192.0.2.10:443', 'certificate-authority-data': 'ZGVtbw==' } }],
  contexts: [{ name: 'aks-demo-test', context: { cluster: 'aks-demo-test', user: 'clusterUser_rg-demo_aks-demo-test', namespace: 'demo-idp' } }],
  'current-context': 'aks-demo-test',
  users: [{ name: 'clusterUser_rg-demo_aks-demo-test', user: { exec: { command: 'kubelogin', args: ['get-token'] } } }],
};
const LIST = JSON.stringify({ items: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 'svc-demo', namespace: 'demo-idp' } }] });
const forbidden = () => Object.assign(new Error('kubectl exited with code 1'), { kubectlCode: 1, forbidden: true });
const failed = () => Object.assign(new Error('kubectl exited with code 1'), { kubectlCode: 1, forbidden: false });

/** An exec that answers `config view` with SOURCE and records what every get saw. */
function fakeKubectl({ onGet = () => LIST } = {}) {
  const calls = [];
  const seen = [];
  const exec = async (args, env = {}) => {
    calls.push(args);
    if (args[0] === 'config') return JSON.stringify(SOURCE);
    const file = env.KUBECONFIG;
    seen.push({ file, cache: env.KUBECACHEDIR, config: file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined, mode: file && existsSync(file) ? statSync(file).mode & 0o777 : undefined });
    return onGet(args);
  };
  return { exec, calls, seen };
}

test('kubectl token sign-in: a private temporary kubeconfig carries the token, and is gone afterwards', async () => {
  const { exec, calls, seen } = fakeKubectl();
  const { items } = await collectKubernetes({ context: 'aks-demo-test', namespaces: ['demo-idp'] }, { exec, token: TOKEN });
  assert.ok(items.length > 0);
  assert.ok(seen.length > 0);
  const file = seen[0].file;
  assert.ok(seen.every((s) => s.file === file), 'every kubectl get uses the same temporary kubeconfig');
  assert.ok(file.startsWith(tmpdir()), 'the copy is under the temporary folder');
  assert.ok(seen[0].cache.startsWith(dirname(file)), 'the discovery cache stays in the private folder');
  const { config } = seen[0];
  assert.deepEqual(config.users, [{ name: 'cloud-mapper-token', user: { token: TOKEN } }], 'the user is the token and nothing else');
  assert.equal(config.contexts[0].context.user, 'cloud-mapper-token');
  assert.equal(config.contexts[0].context.cluster, 'aks-demo-test');
  assert.deepEqual(config.clusters, SOURCE.clusters);
  if (process.platform !== 'win32') assert.equal(seen[0].mode, 0o600);
  assert.ok(!existsSync(file) && !existsSync(dirname(file)), 'the temporary folder is removed');
  assert.ok(!calls.flat().some((a) => a.includes(TOKEN)), 'the token is never on the command line');
  const view = calls.find((a) => a[0] === 'config');
  assert.ok(view.includes('--minify') && view.includes('--context') && view.includes('aks-demo-test'), 'only the env file\'s context is copied');
});

test('kubectl token sign-in: the temporary kubeconfig is removed when the scan fails', async () => {
  const { exec, seen } = fakeKubectl({ onGet: () => { throw failed(); } });
  await assert.rejects(collectKubernetes({ context: 'aks-demo-test', namespaces: ['demo-idp'] }, { exec, token: TOKEN }));
  assert.equal(seen.length, 1);
  assert.ok(!existsSync(seen[0].file) && !existsSync(dirname(seen[0].file)));
});

test('kubectl token sign-in: an unreadable kubeconfig is reported without values', async () => {
  const exec = async () => { throw Object.assign(new Error('kubectl exited with code 1'), { kubectlCode: 1 }); };
  await assert.rejects(prepareKubeAccess({ context: 'aks-demo-test', kubeconfig: '/demo/kube/test.kubeconfig' }, { exec, token: TOKEN }),
    (e) => !/aks-demo|demo-token|192\.0\.2|\/demo\//.test(e.message));
  const empty = async () => JSON.stringify({ clusters: [], contexts: [] });
  await assert.rejects(prepareKubeAccess({}, { exec: empty, token: TOKEN }), /no context/);
});

test('kubectl: a forbidden cluster-scoped read is skipped; other failures still fail the scan', async () => {
  const cluster = (args) => args.includes('ingressclasses.networking.k8s.io') || args.includes('clustersecretstores.external-secrets.io');
  const ok = fakeKubectl({ onGet: (args) => { if (cluster(args)) throw forbidden(); return LIST; } });
  const result = await collectKubernetes({ context: 'aks-demo-test', namespaces: ['demo-idp'] }, { exec: ok.exec, token: TOKEN });
  assert.deepEqual(result.skipped.sort(), ['clustersecretstores.external-secrets.io', 'ingressclasses.networking.k8s.io']);
  assert.deepEqual(result.forbidden.sort(), result.skipped, 'both were 403s, so the warning can say so');

  // A custom resource that is missing, not forbidden, is skipped without being called forbidden.
  const missing = fakeKubectl({ onGet: (args) => { if (args.some((a) => a.startsWith('secretproviderclasses'))) throw failed(); return LIST; } });
  const m = await collectKubernetes({ namespaces: ['demo-idp'] }, { exec: missing.exec, token: '' });
  assert.deepEqual(m.skipped, ['secretproviderclasses.secrets-store.csi.x-k8s.io']);
  assert.deepEqual(m.forbidden, []);

  // A cluster-scoped read that fails for another reason (unreachable, timeout) is not hidden.
  const down = fakeKubectl({ onGet: (args) => { if (args.includes('ingressclasses.networking.k8s.io')) throw failed(); return LIST; } });
  await assert.rejects(collectKubernetes({ namespaces: ['demo-idp'] }, { exec: down.exec, token: '' }));

  // Forbidden on the namespaced core reads fails the scan: the map would be empty, not partial.
  const core = fakeKubectl({ onGet: (args) => { if (args.includes('get') && args.some((a) => a.startsWith('services,'))) throw forbidden(); return LIST; } });
  await assert.rejects(collectKubernetes({ namespaces: ['demo-idp'] }, { exec: core.exec, token: '' }));
});

test('kubectl: a 403 is recognised from kubectl\'s message, other failures are not', () => {
  assert.ok(isForbidden('Error from server (Forbidden): ingressclasses.networking.k8s.io is forbidden: User "system:serviceaccount:demo-idp:reader-demo" cannot list resource "ingressclasses" in API group "networking.k8s.io" at the cluster scope'));
  assert.ok(!isForbidden('Unable to connect to the server: dial tcp 192.0.2.10:443: i/o timeout'));
  assert.ok(!isForbidden('error: the server doesn\'t have a resource type "clustersecretstores"'));
  assert.ok(!isForbidden(undefined));
});

test('env file kubernetes.kubeconfig: resolved against the env file\'s folder and handed to kubectl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-env-'));
  try {
    writeFileSync(join(dir, 'test.kubeconfig'), JSON.stringify(SOURCE));
    const envFile = join(dir, 'env.local.json');
    const k = kubernetesConfig({ kubernetes: { context: 'aks-demo-test', namespaces: ['demo-idp'], kubeconfig: 'test.kubeconfig' } }, envFile);
    assert.equal(k.kubeconfig, join(dir, 'test.kubeconfig'));

    // Without a token, kubectl reads that file as it is.
    const { exec, seen, calls } = fakeKubectl();
    await collectKubernetes(k, { exec, token: '' });
    assert.ok(seen.every((s) => s.file === k.kubeconfig && s.cache === undefined));
    assert.ok(!calls.some((a) => a[0] === 'config'));

    // With one, the copy is made from that file.
    let source;
    const viaFile = async (args, env = {}) => { if (args[0] === 'config') { source = env.KUBECONFIG; return JSON.stringify(SOURCE); } return LIST; };
    await collectKubernetes(k, { exec: viaFile, token: TOKEN });
    assert.equal(source, k.kubeconfig);

    assert.throws(() => kubernetesConfig({ kubernetes: { kubeconfig: 'missing.kubeconfig' } }, envFile), (e) => !e.message.includes('missing.kubeconfig') && !e.message.includes(dir));
    assert.equal(kubernetesConfig({ kubernetes: { context: 'aks-demo-test' } }, envFile).kubeconfig, undefined, 'without the key, behaviour stays as before');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
