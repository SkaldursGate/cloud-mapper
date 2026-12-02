import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createVerify, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getArmToken, loadCertificate } from '../src/collectors/azure/credentials.js';
import { FIXTURES } from './helpers.js';

// Invented, self-signed: test/fixtures/cert/README.md.
const CERT = join(FIXTURES, 'cert');
const TENANT = '00000000-0000-0000-0000-0000000000aa';
const CLIENT = '00000000-0000-0000-0000-0000000000bb';
const NOW = Date.parse('2026-12-01T10:00:00Z'); // the fixture certificate is valid from 2026-11-27 10:14
const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** A token endpoint that records what it was sent. */
function endpoint(response = { ok: true, json: async () => ({ access_token: 'arm-token' }) }) {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, body: Object.fromEntries(new URLSearchParams(init.body)) }); return response; };
  return { calls, fetchImpl };
}

test('a certificate signs a client assertion Entra ID can verify, and no secret is sent', async () => {
  const { calls, fetchImpl } = endpoint();
  const env = { AZURE_TENANT_ID: TENANT, AZURE_CLIENT_ID: CLIENT, AZURE_CLIENT_CERTIFICATE_PATH: join(CERT, 'test-cert.pem') };
  assert.equal(await getArmToken({ env, fetchImpl, now: NOW }), 'arm-token');
  const { url, body } = calls[0];
  assert.equal(url, `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
  assert.equal(body.grant_type, 'client_credentials');
  assert.equal(body.scope, 'https://management.azure.com/.default');
  assert.equal(body.client_assertion_type, 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  assert.ok(!('client_secret' in body));

  const [h, p, s] = body.client_assertion.split('.');
  const header = decode(h);
  const payload = decode(p);
  const cert = new X509Certificate(readFileSync(join(CERT, 'cert.pem')));
  assert.equal(header.alg, 'RS256');
  assert.equal(header.x5t, createHash('sha1').update(cert.raw).digest('base64url'), 'names the certificate by thumbprint');
  assert.equal(header['x5t#S256'], createHash('sha256').update(cert.raw).digest('base64url'));
  assert.equal(payload.aud, url);
  assert.equal(payload.iss, CLIENT);
  assert.equal(payload.sub, CLIENT);
  assert.equal(payload.iat, NOW / 1000);
  assert.equal(payload.exp - payload.iat, 600, 'Entra accepts at most ten minutes');
  assert.match(payload.jti, /^[0-9a-f-]{36}$/);
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(cert.publicKey, Buffer.from(s, 'base64url')), 'signed by the certificate\'s key');
});

test('an encrypted key needs its password, and the error never shows the key', async () => {
  const path = join(CERT, 'test-cert-encrypted.pem');
  assert.throws(() => loadCertificate(path, undefined, NOW), /is encrypted: set AZURE_CLIENT_CERTIFICATE_PASSWORD/);
  assert.throws(() => loadCertificate(path, 'p4ss-value-xyz', NOW), (e) => /could not be read/.test(e.message) && !/BEGIN|p4ss-value-xyz/.test(e.message));
  assert.ok(loadCertificate(path, 'test-only-passphrase', NOW).key);
});

test('a certificate is refused when its key is another one, when expired or not yet valid, and when not PEM', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-cert-'));
  try {
    const mismatched = join(dir, 'mismatched.pem');
    writeFileSync(mismatched, readFileSync(join(CERT, 'cert.pem'), 'utf8') + readFileSync(join(CERT, 'other-key.pem'), 'utf8'));
    assert.throws(() => loadCertificate(mismatched, undefined, NOW), /does not belong to the certificate/);
    const keyOnly = join(dir, 'key-only.pem');
    writeFileSync(keyOnly, readFileSync(join(CERT, 'other-key.pem')));
    assert.throws(() => loadCertificate(keyOnly, undefined, NOW), /holds no certificate/);
    const pfx = join(dir, 'cert.pfx');
    writeFileSync(pfx, Buffer.from([0x30, 0x82, 0x09, 0x9f, 0x02, 0x01, 0x03]));
    assert.throws(() => loadCertificate(pfx, undefined, NOW), /not PEM \(a \.pfx is not supported/);
    assert.throws(() => loadCertificate(join(dir, 'missing.pem'), undefined, NOW), /^Error: AZURE_CLIENT_CERTIFICATE_PATH could not be read$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const pem = join(CERT, 'test-cert.pem');
  assert.throws(() => loadCertificate(pem, undefined, Date.parse('2040-01-01T00:00:00Z')), /has expired/);
  assert.throws(() => loadCertificate(pem, undefined, Date.parse('2020-01-01T00:00:00Z')), /not valid yet/);
  const warnings = [];
  const validTo = Date.parse(new X509Certificate(readFileSync(join(CERT, 'cert.pem'))).validTo);
  loadCertificate(pem, undefined, validTo - 10 * 86_400_000, (w) => warnings.push(w));
  assert.deepEqual(warnings, ['the sign-in certificate expires in 10 day(s)']);
});

test('AKS workload identity: the projected token is the client assertion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-wi-'));
  try {
    const file = join(dir, 'azure-identity-token');
    writeFileSync(file, 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzeXN0ZW06c2VydmljZWFjY291bnQifQ.c2ln\n');
    const { calls, fetchImpl } = endpoint();
    const env = { AZURE_TENANT_ID: TENANT, AZURE_CLIENT_ID: CLIENT, AZURE_FEDERATED_TOKEN_FILE: file };
    assert.equal(await getArmToken({ env, fetchImpl }), 'arm-token');
    assert.equal(calls[0].body.client_assertion, 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzeXN0ZW06c2VydmljZWFjY291bnQifQ.c2ln');
    assert.equal(calls[0].body.client_assertion_type, 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    writeFileSync(file, '');
    await assert.rejects(getArmToken({ env, fetchImpl }), /AZURE_FEDERATED_TOKEN_FILE is empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Azure Identity\'s order: a secret first, then a certificate; a service principal needs tenant and client', async () => {
  const { calls, fetchImpl } = endpoint();
  const both = { AZURE_TENANT_ID: TENANT, AZURE_CLIENT_ID: CLIENT, AZURE_CLIENT_SECRET: 's3cret', AZURE_CLIENT_CERTIFICATE_PATH: join(CERT, 'test-cert.pem') };
  await getArmToken({ env: both, fetchImpl, now: NOW });
  assert.equal(calls[0].body.client_secret, 's3cret');
  assert.ok(!('client_assertion' in calls[0].body));
  await assert.rejects(getArmToken({ env: { AZURE_CLIENT_CERTIFICATE_PATH: join(CERT, 'test-cert.pem') }, fetchImpl }), /AZURE_TENANT_ID and AZURE_CLIENT_ID are needed/);
});

test('a refused token request reports the HTTP status only, never Entra\'s error body', async () => {
  const { fetchImpl } = endpoint({ ok: false, status: 401, json: async () => ({ error_description: `AADSTS700027: client ${CLIENT} in tenant ${TENANT}` }) });
  const env = { AZURE_TENANT_ID: TENANT, AZURE_CLIENT_ID: CLIENT, AZURE_CLIENT_CERTIFICATE_PATH: join(CERT, 'test-cert.pem') };
  await assert.rejects(getArmToken({ env, fetchImpl, now: NOW }), (e) => e.message === 'token request failed with HTTP 401');
});
