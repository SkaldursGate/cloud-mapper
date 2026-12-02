// Checks an env file before a live scan, and prints yes/no only, never a value:
//   node tools/preflight.mjs <env.json> --name <expected environment name>
// It refuses an env file of another environment, placeholders left in, a subscription the az login
// cannot see, and a Kubernetes block without an explicit context and namespaces (kubectl would
// otherwise use whatever context is current, or every namespace). Kubernetes is checked with the
// scan's own sign-in (kubernetes.kubeconfig, CLOUD_MAPPER_KUBE_TOKEN). Exit 0 when every check passes.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { prepareKubeAccess, TOKEN_VARIABLE } from '../src/collectors/kubernetes/kubectl.js';
import { kubernetesConfig } from '../src/cli.js';

const [file] = process.argv.slice(2);
const i = process.argv.indexOf('--name');
const expected = i > 0 ? process.argv[i + 1] : undefined;
if (!file || !expected) { console.error('usage: node tools/preflight.mjs <env.json> --name <expected environment name>'); process.exit(2); }

const results = [];
const check = (label, ok) => results.push([label, Boolean(ok)]);
let env;
try { env = JSON.parse(readFileSync(file, 'utf8')); } catch { console.log('NO   env file readable as JSON'); process.exit(1); }

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
check(`name is ${expected}`, env.name === expected);
check('no <placeholders> left', !/[<>]/.test(JSON.stringify(env)));
const scopes = env.azure?.scopes ?? [];
check('azure scopes: at least one', scopes.length > 0);
check('every scope subscription is a GUID', scopes.every((s) => GUID.test(s.subscription ?? '')));
check('resource groups are plain names, not paths', scopes.every((s) => (s.resourceGroups ?? []).every((rg) => typeof rg === 'string' && rg && !rg.includes('/'))));
const k = env.kubernetes;
check('kubernetes context set (never fall back to the current context)', !k || Boolean(k.context));
check('kubernetes namespaces listed (never all namespaces)', !k || (Array.isArray(k.namespaces) && k.namespaces.length > 0));

// az is a .cmd shim on Windows and needs a shell; kubectl is an executable and is called without one.
const sh = (cmd, args, shell = false, extraEnv = {}, stdoutOnFailure = false) => {
  try {
    return execFileSync(shell ? `${cmd} ${args.join(' ')}` : cmd, shell ? [] : args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell, env: { ...process.env, ...extraEnv } });
  } catch (e) {
    return stdoutOnFailure && typeof e.stdout === 'string' ? e.stdout : null;
  }
};
const visible = new Set(JSON.parse(sh('az', ['account', 'list', '--query', '[].id', '-o', 'json'], process.platform === 'win32') ?? '[]').map((s) => s.toLowerCase()));
if (!process.env.AZURE_CLIENT_ID) {
  check('every scope subscription is visible to the az login', scopes.every((s) => visible.has(String(s.subscription).toLowerCase())));
}
if (k?.context) {
  // The same sign-in the scan uses: kubernetes.kubeconfig, and CLOUD_MAPPER_KUBE_TOKEN when set.
  let config;
  try { config = kubernetesConfig(env, file); } catch { config = undefined; }
  if (k.kubeconfig) check('kubernetes.kubeconfig names a file that exists', config);
  let access;
  try { access = config && await prepareKubeAccess(config); } catch { access = undefined; }
  if (process.env[TOKEN_VARIABLE]) check(`kubeconfig usable with ${TOKEN_VARIABLE}`, access);
  if (access) {
    try {
      const contexts = (sh('kubectl', ['config', 'get-contexts', '-o', 'name'], false, access.env) ?? '').split(/\r?\n/);
      check('kube context exists in kubeconfig', contexts.includes(k.context));
      // can-i exits 1 when the answer is no, so its stdout is read whatever the exit code.
      const secrets = (sh('kubectl', ['--context', k.context, 'auth', 'can-i', 'get', 'secrets', '-n', k.namespaces?.[0] ?? 'default'], false, access.env, true) ?? '').trim();
      check('the kube context cannot read Secrets (a read-only account)', secrets === 'no');
    } finally {
      access.cleanup();
    }
  }
}
for (const [label, ok] of results) console.log(`${ok ? 'yes' : 'NO '}  ${label}`);
process.exit(results.every(([, ok]) => ok) ? 0 : 1);
