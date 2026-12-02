// An ARM access token from whatever the host provides. The mapper stores no credential. In order:
//   1. AZURE_CLIENT_SECRET (with AZURE_TENANT_ID, AZURE_CLIENT_ID): client-credentials grant.
//   2. AZURE_CLIENT_CERTIFICATE_PATH (with AZURE_TENANT_ID, AZURE_CLIENT_ID): a PEM file holding the
//      certificate and its private key (AZURE_CLIENT_CERTIFICATE_PASSWORD if the key is encrypted).
//      The tool signs a short-lived client assertion; no secret crosses the network.
//   3. AZURE_FEDERATED_TOKEN_FILE (with AZURE_TENANT_ID, AZURE_CLIENT_ID): AKS workload identity;
//      the projected service account token is the client assertion.
//   4. Otherwise the Azure CLI's current login (`az account get-access-token`).
// The variable names and their order are Azure Identity's own. Errors name what is wrong, never a
// key, a token or a file's contents.

import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, createSign, randomUUID, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const ARM_SCOPE = 'https://management.azure.com/.default';
const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const ASSERTION_LIFETIME_S = 600; // Entra accepts at most ten minutes
const run = promisify(execFile);
const b64url = (buf) => Buffer.from(buf).toString('base64url');

/**
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, now?: number, warn?: (msg: string) => void }} [deps]
 * @returns {Promise<string>}
 */
export async function getArmToken({ env = process.env, fetchImpl = fetch, now = Date.now(), warn = () => {} } = {}) {
  const { AZURE_TENANT_ID: tenant, AZURE_CLIENT_ID: client } = env;
  const servicePrincipal = env.AZURE_CLIENT_SECRET || env.AZURE_CLIENT_CERTIFICATE_PATH || env.AZURE_FEDERATED_TOKEN_FILE;
  if (servicePrincipal && !(tenant && client)) {
    throw new Error('AZURE_TENANT_ID and AZURE_CLIENT_ID are needed with a client secret, certificate or federated token');
  }
  if (env.AZURE_CLIENT_SECRET) {
    return requestToken(fetchImpl, tenant, { client_id: client, client_secret: env.AZURE_CLIENT_SECRET });
  }
  if (env.AZURE_CLIENT_CERTIFICATE_PATH) {
    const cert = loadCertificate(env.AZURE_CLIENT_CERTIFICATE_PATH, env.AZURE_CLIENT_CERTIFICATE_PASSWORD, now, warn);
    const assertion = signClientAssertion({ tenant, client, cert, now });
    return requestToken(fetchImpl, tenant, { client_id: client, client_assertion_type: ASSERTION_TYPE, client_assertion: assertion });
  }
  if (env.AZURE_FEDERATED_TOKEN_FILE) {
    let assertion;
    try { assertion = readFileSync(env.AZURE_FEDERATED_TOKEN_FILE, 'utf8').trim(); } catch { throw new Error('AZURE_FEDERATED_TOKEN_FILE could not be read'); }
    if (!assertion) throw new Error('AZURE_FEDERATED_TOKEN_FILE is empty');
    return requestToken(fetchImpl, tenant, { client_id: client, client_assertion_type: ASSERTION_TYPE, client_assertion: assertion });
  }
  return azureCliToken();
}

async function requestToken(fetchImpl, tenant, fields) {
  const res = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope: ARM_SCOPE, ...fields }),
  });
  // Entra's error body names the client and tenant and can echo input: report the status only.
  if (!res.ok) throw new Error(`token request failed with HTTP ${res.status}`);
  const body = await res.json();
  if (!body.access_token) throw new Error('token response carried no access token');
  return body.access_token;
}

async function azureCliToken() {
  try {
    // az is a .cmd shim on Windows, so it needs a shell. The arguments are constants: pass them as
    // one command string there (Node warns, DEP0190, when an argument array goes through a shell).
    const args = ['account', 'get-access-token', '--resource', 'https://management.azure.com/', '--query', 'accessToken', '-o', 'tsv'];
    const { stdout } = process.platform === 'win32'
      ? await run(`az ${args.join(' ')}`, { shell: true, windowsHide: true })
      : await run('az', args, { windowsHide: true });
    const token = stdout.trim();
    if (!token) throw new Error('empty token');
    return token;
  } catch {
    throw new Error('no Azure credential: set AZURE_TENANT_ID and AZURE_CLIENT_ID with AZURE_CLIENT_SECRET, AZURE_CLIENT_CERTIFICATE_PATH or AZURE_FEDERATED_TOKEN_FILE, or sign in with `az login`');
  }
}

/**
 * Reads a PEM file holding a certificate and its private key, in either order, and checks that
 * they belong together and that the certificate is valid now. PKCS#12 (.pfx) files are refused:
 * Node cannot read them without a dependency; `openssl pkcs12 -in cert.pfx -nodes` converts one.
 * @returns {{ der: Buffer, key: import('node:crypto').KeyObject }}
 */
export function loadCertificate(path, password, now = Date.now(), warn = () => {}) {
  let text;
  try { text = readFileSync(path); } catch { throw new Error('AZURE_CLIENT_CERTIFICATE_PATH could not be read'); }
  const pem = text.toString('utf8');
  if (!pem.includes('-----BEGIN')) throw new Error('the certificate file is not PEM (a .pfx is not supported: convert it with openssl pkcs12 -nodes)');
  const certBlock = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  const keyBlock = pem.match(/-----BEGIN (?:ENCRYPTED |RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:ENCRYPTED |RSA |EC )?PRIVATE KEY-----/);
  if (!certBlock) throw new Error('the certificate file holds no certificate');
  if (!keyBlock) throw new Error('the certificate file holds no private key');
  let cert;
  try { cert = new X509Certificate(certBlock[0]); } catch { throw new Error('the certificate in the certificate file could not be read'); }
  let key;
  try {
    key = createPrivateKey({ key: keyBlock[0], format: 'pem', ...(password ? { passphrase: password } : {}) });
  } catch {
    throw new Error(password || !keyBlock[0].includes('ENCRYPTED')
      ? 'the private key could not be read (wrong AZURE_CLIENT_CERTIFICATE_PASSWORD, or not a PEM key)'
      : 'the private key is encrypted: set AZURE_CLIENT_CERTIFICATE_PASSWORD');
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('Entra ID client assertions need an RSA certificate');
  if (!cert.checkPrivateKey(key)) throw new Error('the private key does not belong to the certificate');
  const from = Date.parse(cert.validFrom);
  const to = Date.parse(cert.validTo);
  if (now < from) throw new Error('the certificate is not valid yet');
  if (now > to) throw new Error('the certificate has expired');
  const days = Math.floor((to - now) / 86_400_000);
  if (days < 30) warn(`the sign-in certificate expires in ${days} day(s)`);
  return { der: cert.raw, key };
}

/**
 * A client assertion as Entra ID expects it: a JWT signed RS256 with the certificate's key, its
 * header naming the certificate by SHA-1 and SHA-256 thumbprint.
 */
export function signClientAssertion({ tenant, client, cert, now = Date.now() }) {
  const iat = Math.floor(now / 1000);
  const header = {
    alg: 'RS256', typ: 'JWT',
    x5t: b64url(createHash('sha1').update(cert.der).digest()),
    'x5t#S256': b64url(createHash('sha256').update(cert.der).digest()),
  };
  const payload = {
    aud: `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
    iss: client, sub: client, jti: randomUUID(), iat, nbf: iat, exp: iat + ASSERTION_LIFETIME_S,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = createSign('RSA-SHA256').update(input).sign(cert.key);
  return `${input}.${b64url(signature)}`;
}
