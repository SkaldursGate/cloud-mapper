import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTokenizer, detectText, scrubText, restoreText, LeakError, DETECTORS } from '../../src/scrub/index.js';

const vectors = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'vectors', 'detectors.json'), 'utf8'));
const KEY = Buffer.from(vectors.key, 'hex');
const SCRUB_ONLY_OFF = { detectJwt: false, detectGuid: false, detectHost: false };
const run = (text, config) => {
  const { text: out, mapping } = detectText(text, createTokenizer(KEY, vectors.runId), config);
  return { redacted: out, mapping: Object.fromEntries(mapping) };
};

test('the relay\'s built-in detectors match the relay: the vectors it generated', () => {
  assert.deepEqual(DETECTORS.filter((d) => d.relay).map((d) => d.label), ['EMAIL', 'IPV6', 'IPV4', 'IBAN', 'CREDIT_CARD', 'PHONE'], 'the relay\'s order');
  for (const c of vectors.cases) {
    const got = run(c.text, { ...SCRUB_ONLY_OFF, ...c.config });
    assert.equal(got.redacted, c.redacted, c.name);
    assert.deepEqual(got.mapping, c.mapping, c.name);
  }
});

test('with scrub\'s own detectors on, text without their shapes still comes out as the relay\'s', () => {
  const withoutHostShapes = vectors.cases.filter((c) => c.config?.detectEmail !== false); // that one leaves a domain bare
  assert.ok(withoutHostShapes.length >= 7);
  for (const c of withoutHostShapes) assert.equal(run(c.text, c.config).redacted, c.redacted, c.name);
});

test('scrub\'s own detectors: JWTs, GUIDs and host names', () => {
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJkZW1vIn0.c2lnbmF0dXJl';
  const text = [
    `Authorization: Bearer ${jwt}`,
    'request 12345678-1234-1234-1234-123456789012 failed', // all digits: card and phone must not get it first
    'GET https://login.demo-bank.example/oauth/v2/token from idp-runtime.demo-idp.svc.cluster.local:8443',
    'kv-demo.vault.azure.net and Login.Demo-Bank.Example.', // a sentence's last dot is not part of the host
    'keep: index.js, config.yaml, v1.29.3, node.js, README.md',
  ].join('\n');
  const { redacted, mapping } = run(text, {});
  const lines = redacted.split('\n');
  assert.match(lines[0], /^Authorization: Bearer \[JWT_[0-9a-f]{8}\]$/);
  assert.match(lines[1], /^request \[GUID_[0-9a-f]{8}\] failed$/);
  assert.match(lines[2], /^GET https:\/\/\[HOST_[0-9a-f]{8}\]\/oauth\/v2\/token from \[HOST_[0-9a-f]{8}\]:8443$/);
  assert.match(lines[3], /^\[HOST_[0-9a-f]{8}\] and \[HOST_[0-9a-f]{8}\]\.$/);
  assert.equal(lines[4], 'keep: index.js, config.yaml, v1.29.3, node.js, README.md');
  assert.ok(Object.values(mapping).includes('idp-runtime.demo-idp.svc.cluster.local'));
});

test('the dictionary goes first: a known value keeps its label, and no detector looks inside a token', () => {
  const dict = new Map([['10.20.4.10', 'IP_LOAD_BALANCER'], ['login.demo-bank.example', 'HOST_GATEWAY']]);
  const r = { key: KEY, runId: vectors.runId };
  const { text } = scrubText('lb 10.20.4.10, host login.demo-bank.example, client 198.51.100.23', dict, r, { detect: true });
  assert.match(text, /^lb \[IP_LOAD_BALANCER_([0-9a-f]{8})\], host \[HOST_GATEWAY_[0-9a-f]{8}\], client \[IPV4_[0-9a-f]{8}\]$/);
  // One value, one suffix in a run, whichever label found it: the log and the map line up.
  const mapSuffix = text.match(/IP_LOAD_BALANCER_([0-9a-f]{8})/)[1];
  assert.match(run('lb 10.20.4.10', {}).redacted, new RegExp(`\\[IPV4_${mapSuffix}\\]`));
});

test('detection is off unless asked for, so the map\'s own output is unchanged', () => {
  const dict = new Map([['kv-demo', 'NAME_SECRET_STORE']]);
  assert.equal(scrubText('kv-demo at registry.k8s.io', dict, { key: KEY }).text.endsWith(' at registry.k8s.io'), true);
  assert.throws(() => scrubText('client 198.51.100.23', dict, { key: KEY }), LeakError, 'without detection the guard still refuses');
});

test('log text: everything shaped is tokenized; allowed values pass the guard; restore reverses it', () => {
  const log = 'ops@demo-bank.example from 198.51.100.23 (bind 10.0.0.1) id 0f8fad5b-d9cb-469f-a165-70867728950e';
  const r = { key: KEY, runId: 'run-log' };
  // Without the GUID detector, the relay's phone pattern takes digits out of a GUID's middle:
  // the reason GUID runs before it.
  assert.match(detectText(log, createTokenizer(KEY, 'run-log'), { detectGuid: false }).text, /-a\[PHONE_[0-9a-f]{8}\]e$/);
  assert.throws(() => scrubText('id 0f8fad5b-d9cb-469f-a165-cafebabedead', new Map(), r, { detect: { detectGuid: false } }),
    LeakError, 'a GUID left whole is refused');
  const { text, mapping } = scrubText(log, new Map(), r, { detect: { allowPatterns: ['^10\\.0\\.0\\.1$'] } });
  assert.match(text, /^\[EMAIL_[0-9a-f]{8}\] from \[IPV4_[0-9a-f]{8}\] \(bind 10\.0\.0\.1\) id \[GUID_[0-9a-f]{8}\]$/);
  assert.equal(restoreText(text, mapping), log);
  assert.equal(restoreText(`${text} [IPV4_00000000]`, Object.fromEntries(mapping)), `${log} [IPV4_00000000]`, 'an unknown token stays');
});
