import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineTool, ToolError, UsageError, EXIT, durationFlag, intFlag, parseJson } from '../src/cli.js';
import { toYaml } from '../src/yaml.js';
import { getAzureToken } from '../src/azure.js';

function sink() {
  let text = '';
  return { write: (s) => { text += s; }, get text() { return text; } };
}

test('defineTool prints compact JSON by default and pretty with --pretty', async () => {
  const main = defineTool({ name: 't', usage: 'usage: t', run: async () => ({ output: { a: 1 } }) });
  const out = sink();
  assert.equal(await main([], { stdout: out, stderr: sink() }), 0);
  assert.equal(out.text, '{"a":1}\n');
  const pretty = sink();
  await main(['--pretty'], { stdout: pretty, stderr: sink() });
  assert.equal(pretty.text, '{\n  "a": 1\n}\n');
});

test('defineTool maps errors to exit codes without leaking messages of foreign errors', async () => {
  const err = sink();
  const leaky = defineTool({ name: 't', usage: 'u', run: async () => { JSON.parse('{"secret": hunter2}'); } });
  assert.equal(await leaky([], { stdout: sink(), stderr: err }), EXIT.ERROR);
  assert.doesNotMatch(err.text, /hunter2/);
  assert.match(err.text, /unexpected SyntaxError/);

  const refused = defineTool({ name: 't', usage: 'u', run: async () => { throw new ToolError('no', EXIT.REFUSED); } });
  assert.equal(await refused([], { stdout: sink(), stderr: sink() }), EXIT.REFUSED);

  const usage = defineTool({ name: 't', usage: 'u', run: async () => { throw new UsageError('bad'); } });
  assert.equal(await usage([], { stdout: sink(), stderr: sink() }), EXIT.USAGE);

  const strict = defineTool({ name: 't', usage: 'u', run: async () => ({}) });
  assert.equal(await strict(['--nope'], { stdout: sink(), stderr: sink() }), EXIT.USAGE);
});

test('flag helpers', () => {
  assert.equal(durationFlag({ since: '6h' }, 'since'), 6 * 3600e3);
  assert.equal(durationFlag({}, 'since', 5), 5);
  assert.throws(() => durationFlag({ since: '6 hours' }, 'since'), UsageError);
  assert.equal(intFlag({ n: '3' }, 'n', 1), 3);
  assert.throws(() => intFlag({ n: '-1' }, 'n', 1), UsageError);
  assert.throws(() => parseJson('{"password": "x"', 'file.json'), (e) => e instanceof ToolError && !e.message.includes('password'));
});

test('toYaml writes block YAML and quotes strings that would change type', () => {
  const y = toYaml({
    name: 'web',
    replicas: 3,
    tag: '1.20',
    flag: 'true',
    empty: '',
    labels: { app: 'web', 'a/b': 'c: d' },
    ports: [{ port: 80, name: 'http' }, { port: 443 }],
    args: ['--x', 'plain'],
    none: [],
    script: 'line one\nline two\n',
  });
  assert.equal(y, [
    'name: web',
    'replicas: 3',
    'tag: "1.20"',
    'flag: "true"',
    'empty: ""',
    'labels:',
    '  app: web',
    '  a/b: "c: d"',
    'ports:',
    '- port: 80',
    '  name: http',
    '- port: 443',
    'args:',
    '- "--x"',
    '- plain',
    'none: []',
    'script: |',
    '  line one',
    '  line two',
    '',
  ].join('\n'));
});

test('getAzureToken uses client credentials when all three variables are set', async () => {
  let seen;
  const token = await getAzureToken('https://api.loganalytics.io/', {
    env: { AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's' },
    fetchImpl: async (url, init) => { seen = { url, body: String(init.body) }; return { ok: true, json: async () => ({ access_token: 'tok' }) }; },
  });
  assert.equal(token, 'tok');
  assert.match(seen.body, /scope=https%3A%2F%2Fapi.loganalytics.io%2F.default/);
});

test('getAzureToken falls back to the Azure CLI and fails without values in the message', async () => {
  const token = await getAzureToken('https://management.azure.com/', { env: {}, execImpl: async () => ({ stdout: 'cli-token\n' }) });
  assert.equal(token, 'cli-token');
  await assert.rejects(getAzureToken('x', { env: {}, execImpl: async () => { throw new Error('boom'); } }), /no Azure credential/);
});
