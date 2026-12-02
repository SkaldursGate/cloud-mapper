import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readerManifest, readerYaml } from '../tools/gen-k8s-reader.mjs';
import { REQUESTED_RESOURCES } from '../src/collectors/kubernetes/kubectl.js';
import { FIXTURES } from './helpers.js';

const ROOT = join(FIXTURES, '..', '..');

test('the committed RBAC manifest is what the generator prints', () => {
  assert.equal(readFileSync(join(ROOT, 'docs', 'setup', 'kubernetes-reader.yaml'), 'utf8'),
    readerYaml({ namespaces: ['demo-idp', 'ingress-nginx'] }),
    'regenerate: node tools/gen-k8s-reader.mjs --namespaces demo-idp,ingress-nginx > docs/setup/kubernetes-reader.yaml');
});

test('the reader role allows exactly what cloud-mapper reads: get and list, never Secrets or ConfigMaps', () => {
  const docs = readerManifest({ namespaces: ['a', 'b'] });
  const roles = docs.filter((d) => d.kind === 'ClusterRole');
  const granted = roles.flatMap((r) => r.rules.flatMap((rule) => rule.resources.map((res) => (rule.apiGroups[0] ? `${res}.${rule.apiGroups[0]}` : res))));
  assert.deepEqual([...granted].sort(), [...REQUESTED_RESOURCES].sort());
  for (const rule of roles.flatMap((r) => r.rules)) {
    assert.deepEqual(rule.verbs, ['get', 'list']);
    assert.ok(!rule.resources.includes('secrets') && !rule.resources.includes('configmaps') && !rule.resources.includes('*'));
  }
  // Namespaced reads are granted per scanned namespace only; just the two cluster-wide types go cluster-wide.
  assert.deepEqual(docs.filter((d) => d.kind === 'RoleBinding').map((d) => d.metadata.namespace), ['a', 'b']);
  const clusterBinding = docs.find((d) => d.kind === 'ClusterRoleBinding');
  assert.equal(clusterBinding.roleRef.name, 'cloud-mapper-cluster-reader');
  assert.deepEqual(roles.find((r) => r.metadata.name === 'cloud-mapper-cluster-reader').rules.flatMap((r) => r.resources), ['nodes', 'clustersecretstores', 'ingressclasses']);
  assert.equal(docs.find((d) => d.kind === 'ServiceAccount').automountServiceAccountToken, false);
});
