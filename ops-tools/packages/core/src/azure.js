// An Azure access token for a given resource, from whatever the host provides. No tool stores a
// credential. Same order as cloud-mapper's credentials.js:
//   1. AZURE_TENANT_ID + AZURE_CLIENT_ID + AZURE_CLIENT_SECRET: client-credentials grant
//      (how the canvas relay hands a secret set to a run-command node).
//   2. Otherwise the Azure CLI's current login (`az account get-access-token`).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ToolError } from './cli.js';

const run = promisify(execFile);

export const RESOURCES = Object.freeze({
  arm: 'https://management.azure.com/',
  logAnalytics: 'https://api.loganalytics.io/',
});

/**
 * @param {string} resource one of RESOURCES
 * @param {{ env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, execImpl?: typeof run }} [deps]
 */
export async function getAzureToken(resource, { env = process.env, fetchImpl = fetch, execImpl = run } = {}) {
  const { AZURE_TENANT_ID: tenant, AZURE_CLIENT_ID: client, AZURE_CLIENT_SECRET: secret } = env;
  if (tenant && client && secret) {
    const res = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: secret, scope: `${resource}.default` }),
    });
    if (!res.ok) throw new ToolError(`token request failed with HTTP ${res.status}`);
    const body = await res.json();
    if (!body.access_token) throw new ToolError('token response carried no access token');
    return body.access_token;
  }
  try {
    const { stdout } = await execImpl('az', ['account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'],
      { shell: process.platform === 'win32', windowsHide: true });
    const token = stdout.trim();
    if (!token) throw new Error('empty token');
    return token;
  } catch {
    throw new ToolError('no Azure credential: set AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET, or sign in with `az login`');
  }
}
