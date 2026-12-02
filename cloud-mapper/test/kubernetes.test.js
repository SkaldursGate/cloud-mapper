import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../src/graph/graph.js';
import { addAzureResources, kindForHost } from '../src/collectors/azure/normalize.js';
import { addKubernetesObjects, parseImage, typeKey } from '../src/collectors/kubernetes/normalize.js';
import { collectKubernetes, REQUESTED_RESOURCES } from '../src/collectors/kubernetes/kubectl.js';
import { resolveJoins } from '../src/rules/joins.js';
import { buildScan, buildGraph, renderView } from '../src/scan.js';
import { isVersionTag } from '../src/collectors/kubernetes/image-tag.js';
import { readFixture, edgeStrings } from './helpers.js';
import { buildDictionary } from '../src/output/dictionary.js';
import { loadPolicy } from '../src/classify/policy.js';

const env = readFixture('env-demo.json');
const azureRows = readFixture('azure-demo.json');
const k8sItems = readFixture('k8s-demo.json').items;

function demoGraph({ withAzure = true } = {}) {
  const graph = new Graph();
  if (withAzure) addAzureResources(azureRows, graph);
  const { unmapped } = addKubernetesObjects(k8sItems, graph, { cluster: 'aks-demo-prod' });
  resolveJoins(graph, { kindForHost });
  graph.assignKeys();
  return { graph, unmapped };
}

const byName = (graph, providerType, name) =>
  [...graph.nodes.values()].find((n) => n.providerType === providerType && n.name === name);
const attr = (node, name) => node.attrs.filter((a) => a.name === name).map((a) => a.value);

test('type keys and image references', () => {
  assert.equal(typeKey('v1', 'Service'), 'core/service');
  assert.equal(typeKey('apps/v1', 'StatefulSet'), 'apps/statefulset');
  assert.deepEqual(parseImage('acrdemoprod.azurecr.io/demo/idp:9.1.0'), { registry: 'acrdemoprod.azurecr.io', repository: 'demo/idp', tag: '9.1.0' });
  assert.deepEqual(parseImage('nginx'), { registry: 'docker.io', repository: 'nginx', tag: 'latest' });
  assert.deepEqual(parseImage('localhost:5000/app@sha256:abc'), { registry: 'localhost:5000', repository: 'app', tag: '' });
  assert.deepEqual(parseImage('registry.k8s.io/ingress-nginx/controller:v1.11.2@sha256:abc').tag, 'v1.11.2');
});

test('an image tag is shown only when it is a version and nothing more', () => {
  for (const t of ['9.1.0', 'v1.11.2', '1.29.3-alpine', '2.4.1-rc1', '17-jre', 'v2.9.0-3f2a9c1', 'latest', '1.0.0_amd64']) {
    assert.ok(isVersionTag(t), `${t} is a version`);
  }
  for (const t of ['11.5.3.demobank-017', '9.1.0-feature-login', 'main', 'prod', '', '1.0.0 x', 'customer-1.0']) {
    assert.ok(!isVersionTag(t), `${JSON.stringify(t)} carries a name`);
  }
});

test('a tag with a customer name in it is tokenized in the view and in rollouts', () => {
  const items = structuredClone(k8sItems);
  const tagged = JSON.stringify(items).replaceAll('acrdemoprod.azurecr.io/demo/idp:9.1.0', 'acrdemoprod.azurecr.io/demo/idp:9.1.0.demobank-017');
  const { graph, meta } = buildGraph(env, { azureRows, k8sItems: JSON.parse(tagged), since: '14d', now: Date.parse('2026-11-26T10:00:00Z') });
  const runtime = byName(graph, 'apps/deployment', 'idp-runtime');
  assert.deepEqual(runtime.attrs.filter((a) => a.name === 'imageTag').map((a) => a.class), ['internal-name']);
  const rollout = graph.changes.find((c) => c.source === 'kubernetes' && c.fields.some((f) => f.path.endsWith('imageTag')));
  assert.equal(rollout.fields.find((f) => f.path.endsWith('imageTag')).class, 'internal-name');
  const { view } = renderView(graph, meta, { tokenize: 'self' });
  assert.ok(!view.includes('demobank'), 'the customer name in the tag leaked');
  // Labelled as a tag, not by the workload it sits on, in the graph and in the rollout's values.
  const dict = buildDictionary(graph, loadPolicy('strict'));
  const tags = [
    ...attr(runtime, 'imageTag'),
    ...graph.changes.flatMap((c) => c.fields.filter((f) => f.path.endsWith('imageTag') && f.class !== 'safe').flatMap((f) => [f.before, f.after])),
  ].filter((v) => v && !isVersionTag(v));
  assert.ok(tags.includes('9.1.0.demobank-017'));
  for (const t of tags) assert.equal(dict.get(t), 'NAME_IMAGE_TAG', t);
  // A tag only an older revision had reaches the dictionary through the rollout alone.
  const older = JSON.stringify(items).replaceAll('acrdemoprod.azurecr.io/demo/idp:9.0.3', 'acrdemoprod.azurecr.io/demo/idp:9.0.3.demobank-016');
  const { graph: g2 } = buildGraph(env, { azureRows, k8sItems: JSON.parse(older), since: '14d', now: Date.parse('2026-11-26T10:00:00Z') });
  assert.ok(!attr(byName(g2, 'apps/deployment', 'idp-runtime'), 'imageTag').includes('9.0.3.demobank-016'));
  assert.equal(buildDictionary(g2, loadPolicy('strict')).get('9.0.3.demobank-016'), 'NAME_IMAGE_TAG');
});

test('the request path runs from the Azure load balancer through Kubernetes to the workload', () => {
  const edges = edgeStrings(demoGraph().graph);
  for (const e of [
    'agw-demo-prod -routes-to-> kubernetes-internal [ip-join]',
    'kubernetes-internal -routes-to-> ingress-nginx-controller [ip-join]',
    'ingress-nginx-controller -routes-to-> ingress-nginx-controller [selector-join]',
    'ingress-nginx-controller -routes-to-> idp-login [controller-class-join]',
    'idp-login -routes-to-> idp-runtime [declared-by-api]',
    'idp-runtime -routes-to-> idp-runtime [selector-join]',
  ]) assert.ok(edges.includes(e), `missing ${e}`);
});

test('secret paths reach the Key Vaults, inside and outside the scan scope', () => {
  const edges = edgeStrings(demoGraph().graph);
  for (const e of [
    'idp-runtime -reads-secret-from-> idp-db-credentials [declared-by-api]',
    'idp-db-credentials -reads-secret-from-> demo-kv-store [declared-by-api]',
    'demo-kv-store -reads-secret-from-> kv-customer-demo.vault.azure.net [hostname-join]',
    'demo-kv-store -authenticates-as-> idp-runtime [declared-by-api]',
    'idp-runtime -reads-secret-from-> idp-kv [declared-by-api]',
    'idp-kv -reads-secret-from-> kv-demo-mgmt [hostname-join]',
    'idp-kv -authenticates-as-> id-demo-idsrv [declared-by-api]',
    'idp-runtime -authenticates-as-> id-demo-idsrv [declared-by-api]',
    'idp-runtime -mounts-> idp-config [declared-by-api]',
    'idp-runtime -pulls-from-> acrdemoprod.azurecr.io [hostname-join]',
    'idp-runtime -runs-on-> aks-demo-prod [declared-by-api]',
  ]) assert.ok(edges.includes(e), `missing ${e}`);
});

test('the ingress controller link is medium confidence, since it rests on container flags', () => {
  const { graph } = demoGraph();
  const ingress = byName(graph, 'networking.k8s.io/ingress', 'idp-login');
  const e = graph.edges.find((x) => x.to === ingress.id && x.from.includes('/apps/deployment/'));
  assert.equal(e.confidence, 'medium');
});

test('pods, endpoints and warning events become facts on their owners', () => {
  const { graph } = demoGraph();
  const deploy = byName(graph, 'apps/deployment', 'idp-runtime');
  assert.deepEqual(attr(deploy, 'pods'), ['2']);
  assert.deepEqual(attr(deploy, 'podsReady'), ['1']);
  assert.deepEqual(attr(deploy, 'restarts'), ['7']);
  assert.deepEqual(attr(deploy, 'waiting'), ['CrashLoopBackOff x1']);
  assert.deepEqual(attr(deploy, 'warning').sort(), ['BackOff x12', 'Unhealthy x3']);
  assert.deepEqual(attr(deploy, 'condition'), ['Available=False(MinimumReplicasUnavailable)']);
  const svc = byName(graph, 'core/service', 'idp-runtime');
  assert.deepEqual([attr(svc, 'endpointsReady'), attr(svc, 'endpointsNotReady')], [['1'], ['1']]);
  assert.deepEqual(attr(byName(graph, 'external-secrets.io/externalsecret', 'idp-db-credentials'), 'warning'), ['UpdateFailed x4']);
  assert.ok(![...graph.nodes.values()].some((n) => /^core\/(pod|endpoints|event)$/.test(n.providerType)));
});

test('free text is never kept: event messages, condition messages, odd reasons, env values', () => {
  const json = JSON.stringify(demoGraph().graph);
  for (const text of ['Back-off restarting', 'could not get secret', 'minimum availability', 'Failed to pull', 'hunter2', 'idp-signing-key', '10.244.']) {
    assert.ok(!json.includes(text), `kept "${text}"`);
  }
});

test('Secrets and ConfigMaps are counted and never mapped, even when handed in', () => {
  const { graph, unmapped } = demoGraph();
  assert.equal(unmapped['core/secret'], 1);
  assert.equal(unmapped['core/configmap'], 1);
  const json = JSON.stringify(graph);
  assert.ok(!json.includes('aHVudGVy'));
  assert.ok(!json.includes('https://legacy.demo-bank.example'), 'a ConfigMap value reached the graph');
});

test('broken names and empty selectors are reported by type, without the name', () => {
  const { graph } = demoGraph();
  assert.deepEqual(byName(graph, 'apps/statefulset', 'idp-admin').annotations.sort(),
    ['names a persistentvolumeclaim that was not found', 'names a serviceaccount that was not found']);
  assert.deepEqual(byName(graph, 'core/service', 'idp-legacy').annotations, ['selector matches no workload']);
});

test('a headless Service owns no cluster IP', () => {
  assert.deepEqual(byName(demoGraph().graph, 'core/service', 'idp-admin').owns.ip, []);
});

test('same-named objects get keys qualified by namespace, then by type', () => {
  const { graph } = demoGraph();
  assert.equal(byName(graph, 'core/service', 'idp-runtime').key, 'service/demo-idp/idp-runtime');
  assert.equal(byName(graph, 'apps/deployment', 'idp-runtime').key, 'deployment/demo-idp/idp-runtime');
  assert.equal(byName(graph, 'core/service', 'idp-legacy').key, 'idp-legacy');
  const keys = [...graph.nodes.values()].map((n) => n.key);
  assert.equal(new Set(keys).size, keys.length);
});

test('without Azure, the cluster is a node of its own and the LB IP is a reversed suggestion', () => {
  const { graph } = demoGraph({ withAzure: false });
  assert.ok(graph.nodes.has('k8s-cluster:aks-demo-prod'));
  const s = graph.suggestions.find((x) => x.value === '10.20.4.10');
  assert.equal(s.reverse, true);
  const { view } = buildScan({ ...env, annotations: {}, externals: [] }, { k8sItems, tokenize: 'relay' });
  assert.match(view, /10\.20\.4\.10 -routes-to-> service\/ingress-nginx\/ingress-nginx-controller {2}\[unmatched ip\]/);
});

test('self mode: no sensitive Kubernetes value survives into the view', () => {
  const { view } = buildScan(env, { azureRows, k8sItems, view: 'all', tokenize: 'self' });
  for (const v of ['idp-runtime', 'demo-idp', 'idp-db-credentials', 'idp-db-password', 'demo-kv-store', 'idp-kv', 'idp-config',
    'idp-login-tls', 'acrdemoprod.azurecr.io', 'demo/idp', '10.0.45.10', '10.0.112.40', 'login.demo-bank.example',
    '11111111-2222-3333-4444-555555555555', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'kv-customer-demo.vault.azure.net']) {
    assert.ok(!view.includes(v), `leaked a ${v.length}-char value`);
  }
  for (const safe of ['ingress-nginx/controller', 'v1.11.2', 'CrashLoopBackOff x1', 'condition=Ready=False(SecretSyncedError)', 'namespace=ingress-nginx']) {
    assert.ok(view.includes(safe), `expected ${safe} to stay readable`);
  }
});

test('kubectl: only get, never Secrets or ConfigMaps, and missing operators are skipped', async () => {
  assert.ok(!REQUESTED_RESOURCES.some((r) => /^(secrets|configmaps)\b/.test(r)));
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (args.join(' ').includes('external-secrets.io')) throw Object.assign(new Error('kubectl exited with code 1'), { kubectlCode: 1 });
    return JSON.stringify({ items: [{ apiVersion: 'v1', kind: 'Service', metadata: { name: 's' } }] });
  };
  const { items, skipped } = await collectKubernetes({ context: 'ctx', namespaces: ['a', 'b'] }, { exec });
  assert.ok(calls.every((a) => a[0] === '--context' && a[2] === 'get'));
  assert.ok(!calls.some((a) => /secrets(,|$)|configmaps/.test(a[3]) && !a[3].includes('.')));
  assert.deepEqual(skipped.sort(), ['clustersecretstores.external-secrets.io', 'externalsecrets.external-secrets.io', 'secretstores.external-secrets.io']);
  assert.ok(items.length > 0);
});

test('kubectl: output that is not JSON is reported without quoting it', async () => {
  const exec = async () => 'error: cluster aks-secret-name unreachable';
  await assert.rejects(collectKubernetes({}, { exec }), (e) => !e.message.includes('aks-secret-name'));
});
