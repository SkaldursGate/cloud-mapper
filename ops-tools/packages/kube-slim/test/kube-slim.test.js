import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { slim, slimObject } from '../src/slim.js';
import { main } from '../src/cli.js';

const FIX = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const LIST = JSON.parse(readFileSync(join(FIX, 'pod-list.json'), 'utf8'));
const [POD, SECRET] = LIST.items;

test('pod: bookkeeping and defaults go, configuration and problems stay', () => {
  const p = slimObject(POD);
  assert.equal(p.metadata.managedFields, undefined);
  assert.equal(p.metadata.uid, undefined);
  assert.equal(p.metadata.annotations, undefined);
  assert.deepEqual(p.metadata.ownerReferences, ['ReplicaSet/web-demo-7c9f8d6b5']);
  assert.equal(p.metadata.creationTimestamp, '2026-11-26T09:00:00Z');

  const spec = p.spec;
  for (const k of ['dnsPolicy', 'restartPolicy', 'schedulerName', 'securityContext', 'terminationGracePeriodSeconds', 'serviceAccount', 'serviceAccountName', 'enableServiceLinks', 'priority', 'volumes']) {
    assert.equal(spec[k], undefined, k);
  }
  assert.equal(spec.nodeName, 'aks-nodepool1-00000000-vmss000001');
  assert.deepEqual(spec.tolerations, [{ effect: 'NoSchedule', key: 'workload', operator: 'Equal', value: 'web' }]);
  const c = spec.containers[0];
  assert.deepEqual(c, { name: 'web', image: 'registry.example.test/web-demo:1.4.2', ports: [{ containerPort: 8080 }], readinessProbe: { httpGet: { path: '/healthz', port: 8080 } } });

  const s = p.status;
  assert.deepEqual(s.conditionsOk, ['PodReadyToStartContainers', 'Initialized', 'PodScheduled']);
  assert.equal(s.conditions.length, 2);
  assert.equal(s.conditions[0].reason, 'ContainersNotReady');
  assert.equal(s.conditions[0].lastProbeTime, undefined);
  assert.equal(s.podIPs, undefined);
  assert.deepEqual(s.containerStatuses[0], {
    name: 'web', ready: false, restartCount: 7, started: false,
    state: { waiting: { reason: 'CrashLoopBackOff', message: POD.status.containerStatuses[0].state.waiting.message } },
    lastState: { terminated: { reason: 'Error', exitCode: 1, startedAt: '2026-11-26T09:30:00Z', finishedAt: '2026-11-26T09:30:02Z' } },
  });
});

test('the input object is not modified', () => {
  const before = JSON.stringify(POD);
  slimObject(POD);
  assert.equal(JSON.stringify(POD), before);
});

test('secret values are replaced by their length', () => {
  const s = slimObject(SECRET);
  assert.deepEqual(s.data, { password: '<7 bytes>', user: '<7 bytes>' });
  assert.doesNotMatch(JSON.stringify(s), /aHVudGVy|hunter/);
});

test('events are grouped by object and reason, warnings first', () => {
  const out = slim(LIST);
  assert.equal(out.items.length, 2);
  assert.deepEqual(out.events, [
    { object: 'Pod/web-demo-7c9f8d6b5-abcde', type: 'Warning', reason: 'BackOff', count: 34, last: '2026-11-26T09:40:00Z', message: 'Back-off restarting failed container web in pod web-demo-7c9f8d6b5-abcde_web-demo' },
    { object: 'Pod/web-demo-7c9f8d6b5-abcde', type: 'Normal', reason: 'Pulled', count: 8, last: '2026-11-26T09:29:58Z', message: 'Container image "registry.example.test/web-demo:1.4.2" already present on machine' },
  ]);
});

test('deployment and service defaults', () => {
  const d = slimObject({
    kind: 'Deployment', metadata: { name: 'd' },
    spec: { replicas: 2, progressDeadlineSeconds: 600, revisionHistoryLimit: 10, strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: '25%', maxSurge: '25%' } }, template: { metadata: { creationTimestamp: null, labels: { app: 'd' } }, spec: { containers: [{ name: 'c', image: 'x:latest', imagePullPolicy: 'Always' }], restartPolicy: 'Always' } } },
  });
  assert.deepEqual(d.spec, { replicas: 2, template: { metadata: { labels: { app: 'd' } }, spec: { containers: [{ name: 'c', image: 'x:latest' }] } } });
  const s = slimObject({ kind: 'Service', metadata: { name: 's' }, spec: { clusterIP: '10.0.0.10', clusterIPs: ['10.0.0.10'], ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack', sessionAffinity: 'None', internalTrafficPolicy: 'Cluster', ports: [{ port: 80, targetPort: 8080, protocol: 'TCP' }], type: 'ClusterIP' } });
  assert.deepEqual(s.spec, { clusterIP: '10.0.0.10', ports: [{ port: 80, targetPort: 8080 }], type: 'ClusterIP' });
});

test('a non-default imagePullPolicy is kept', () => {
  const p = slimObject({ kind: 'Pod', metadata: { name: 'p' }, spec: { containers: [{ name: 'c', image: 'x:1.0', imagePullPolicy: 'Always' }] } });
  assert.equal(p.spec.containers[0].imagePullPolicy, 'Always');
});

test('cli prints YAML, much smaller than the input', async () => {
  const input = JSON.stringify(LIST, null, 2);
  let out = '';
  let err = '';
  const code = await main(['--stats'], { stdin: input, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 0);
  assert.match(out, /^items:\n- apiVersion: v1\n {2}kind: Pod/);
  assert.match(err, /% smaller/);
  assert.ok(out.length < input.length / 3, `${out.length} vs ${input.length}`);
  assert.equal(await main(['--format', 'xml'], { stdin: input, stdout: { write: () => {} }, stderr: { write: () => {} } }), 2);
  assert.equal(await main([], { stdin: '{"password": oops', stdout: { write: () => {} }, stderr: { write: (s) => { assert.doesNotMatch(s, /oops/); } } }), 1);
});
