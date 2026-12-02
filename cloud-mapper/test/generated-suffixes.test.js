import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GENERATED_NAME_SUFFIXES } from '../src/collectors/kubernetes/suffixes.js';
import { checkForLeaks, restoreText, scrubText, validateDictionarySuffixes } from '../src/scrub/index.js';

// The real Kubernetes and AKS table, through the same rules the relay enforces. Invented names.
const dict = new Map([
  ['idp-runtime', 'NAME_WORKLOAD'], ['agent-demo', 'NAME_WORKLOAD'], ['db-demo', 'NAME_WORKLOAD'],
  ['nightly-export', 'NAME_WORKLOAD'], ['aks-demo-12345678-vmss', 'NAME_NODE_POOL'],
]);
const run = { key: Buffer.alloc(32, 3), runId: 'run-demo-suffixes' };
const scrub = (text) => scrubText(text, dict, run, { dictionarySuffixes: GENERATED_NAME_SUFFIXES });
const tokenOf = (value) => scrubText(value, dict, run).text;

test('the generated-name table is a list the relay accepts', () => {
  assert.deepEqual(validateDictionarySuffixes(GENERATED_NAME_SUFFIXES), { ok: true });
  assert.deepEqual(validateDictionarySuffixes(JSON.parse(JSON.stringify(GENERATED_NAME_SUFFIXES))), { ok: true }, 'as the recipe carries it');
});

test('every generated name Kubernetes and AKS make is hidden, with its suffix kept', () => {
  const rows = [
    ['idp-runtime-7f9c5d6b8-x2k4q', 'idp-runtime', '-7f9c5d6b8-x2k4q'], // Deployment pod
    ['idp-runtime-7f9c5d6b8', 'idp-runtime', '-7f9c5d6b8'], // ReplicaSet
    ['agent-demo-x2k4q', 'agent-demo', '-x2k4q'], // DaemonSet or Job pod
    ['db-demo-0', 'db-demo', '-0'], // StatefulSet pod
    ['db-demo-12', 'db-demo', '-12'],
    ['nightly-export-29150240', 'nightly-export', '-29150240'], // CronJob's Job
    ['nightly-export-29150240-b7v2x', 'nightly-export', '-29150240-b7v2x'], // and its pod
    ['aks-demo-12345678-vmss000003', 'aks-demo-12345678-vmss', '000003'], // AKS node
  ];
  for (const [name, value, suffix] of rows) {
    const r = scrub(`pod ${name} restarted`);
    assert.equal(r.text, `pod ${tokenOf(value)}${suffix} restarted`, name);
    assert.equal(restoreText(r.text, r.mapping), `pod ${name} restarted`);
  }
});

test('names that fit no generated shape stay as whole-word matching leaves them', () => {
  for (const text of ['idp-runtime-alpha', 'idp-runtime-7f9c5d6b8-x2k4q-a1', 'agent-demo-x2k4q_tmp', 'db-demo-123456', 'aks-demo-12345678-vmss03']) {
    assert.equal(scrub(text).text, text, text);
  }
});

test('the leak check follows the same table', () => {
  assert.deepEqual(checkForLeaks('idp-runtime-7f9c5d6b8-x2k4q', dict, { suffixes: GENERATED_NAME_SUFFIXES }).leakedLabels, ['NAME_WORKLOAD']);
});
