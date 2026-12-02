// The catalog is what a pipeline builder reads instead of the source, so it must be valid,
// current, and name exactly the flags each command line accepts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildCatalog } from '../build-catalog.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('every tool.json is valid and catalog.json is current', () => {
  const { catalog, problems } = buildCatalog(ROOT);
  assert.deepEqual(problems, []);
  const current = readFileSync(join(ROOT, 'catalog.json'), 'utf8');
  assert.equal(current, `${JSON.stringify(catalog, null, 2)}\n`, 'catalog.json is out of date: run npm run catalog');
});

test('every package with a bin has a tool.json whose flags match the CLI', async () => {
  for (const dir of readdirSync(join(ROOT, 'packages'))) {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', dir, 'package.json'), 'utf8'));
    // The MCP server is not a pipeline command; it opts out with "ops-tools": { "manifest": false }.
    if (!pkg.bin || pkg['ops-tools']?.manifest === false) continue;
    const manifestFile = join(ROOT, 'packages', dir, 'tool.json');
    assert.ok(existsSync(manifestFile), `${dir} has a bin but no tool.json`);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    assert.deepEqual(Object.keys(pkg.bin), [manifest.bin], `${dir}: bin name`);
    // scrub keeps its CLI in cli/ because its src/ is a byte copy shared with cloud-mapper.
    const cli = ['src/cli.js', 'cli/cli.js'].map((p) => join(ROOT, 'packages', dir, p)).find((p) => existsSync(p));
    assert.ok(cli, `${dir}: no src/cli.js or cli/cli.js`);
    const { main } = await import(pathToFileURL(cli).href);
    const documented = new Set(manifest.commands.flatMap((c) => c.flags.map((f) => f.name.slice(2))));
    assert.deepEqual([...documented].sort(), [...main.flags].sort(), `${dir}: flags in tool.json vs the CLI`);
  }
});

test('cross-checks: a flag-dependent level names a real flag and covers its values', async () => {
  const { crossCheck } = await import('../build-catalog.mjs');
  const cmd = (values, flags = [{ name: '--tokenize', type: 'string', enum: ['self', 'relay'], default: 'self', description: '' }], extra = {}) =>
    ({ name: 'scan', flags, values, ...extra });
  const m = (c) => ({ commands: [c] });
  assert.deepEqual(crossCheck(m(cmd({ byFlag: '--tokenize', cases: { self: 'tokenized', relay: 'real' } }, undefined, { redactWith: '<out>/dictionary.json', files: [{ path: '<out>/dictionary.json' }] })), 'x'), []);
  assert.match(crossCheck(m(cmd({ byFlag: '--nope', cases: { a: 'real' } })), 'x')[0], /not one of its flags/);
  assert.match(crossCheck(m(cmd({ byFlag: '--tokenize', cases: { self: 'tokenized' } })), 'x')[0], /no level for --tokenize relay/);
  assert.match(crossCheck(m(cmd({ byFlag: '--tokenize', cases: { self: 'tokenized', relay: 'real', other: 'none' } })), 'x')[0], /does not accept/);
  assert.match(crossCheck(m(cmd('tokenized', [], { redactWith: 'd.json' })), 'x')[0], /never real/);
  const emit = [{ name: '--emit', type: 'boolean', description: '' }];
  assert.deepEqual(crossCheck(m(cmd({ byFlag: '--emit', cases: { false: 'none', true: 'real' } }, emit)), 'x'), []);
  assert.match(crossCheck(m(cmd({ byFlag: '--emit', cases: { true: 'real' } }, emit)), 'x')[0], /no level for --emit false/);
  assert.match(crossCheck(m(cmd({ byFlag: '--emit', cases: { false: 'none', true: 'real', yes: 'real' } }, emit)), 'x')[0], /does not accept/);
});

test('cross-checks: a flag-dependent stdout.contentType names a real flag and covers its values', async () => {
  const { crossCheck } = await import('../build-catalog.mjs');
  const format = { name: '--format', type: 'string', enum: ['html', 'json'], default: 'html', description: '' };
  const m = (contentType) => ({ commands: [{ name: 'render', flags: [format], values: 'tokenized', network: [], stdout: { format: 'text', description: '', contentType } }] });
  assert.deepEqual(crossCheck(m('text/html'), 'x'), []);
  assert.deepEqual(crossCheck(m({ byFlag: '--format', cases: { html: 'text/html', json: 'application/json' } }), 'x'), []);
  assert.match(crossCheck(m({ byFlag: '--nope', cases: { html: 'text/html' } }), 'x')[0], /stdout.contentType.byFlag --nope is not one of its flags/);
  assert.match(crossCheck(m({ byFlag: '--format', cases: { html: 'text/html' } }), 'x')[0], /no media type for --format json/);
  assert.match(crossCheck(m({ byFlag: '--format', cases: { html: 'text/html', json: 'application/json', svg: 'image/svg+xml' } }), 'x')[0], /svg, which --format does not accept/);
});

test('the manifest schema accepts a media type or a by-flag map, and refuses an upper-case type', async () => {
  const { default: Ajv2020 } = await import('ajv/dist/2020.js');
  const schema = JSON.parse(readFileSync(join(ROOT, 'schemas', 'tool.schema.json'), 'utf8'));
  const validate = new Ajv2020({ strict: false }).compile({ $ref: '#/$defs/command/properties/stdout', $defs: schema.$defs });
  const ok = (contentType) => validate({ format: 'text', description: '', contentType });
  assert.ok(ok('application/vnd.demo.render+json'));
  assert.ok(ok({ byFlag: '--format', cases: { html: 'text/html' } }));
  assert.ok(!ok('Text/HTML'));
  assert.ok(!ok({ byFlag: '--format', cases: { html: 'not a type' } }));
});

test('cross-checks: patterns, remote effects, requires and files from earlier commands', async () => {
  const { crossCheck } = await import('../build-catalog.mjs');
  const scan = { name: 'scan', flags: [{ name: '--out', type: 'path', description: '' }, { name: '--since', type: 'duration', pattern: '^\d+[mhd]$', description: '' }], network: ['api.example.test'], sideEffects: 'writes-local-files', remoteEffects: 'read-only', values: 'real', files: [{ path: '<out>/dictionary.json', mode: 'write', values: 'local-only', description: '' }], redactWith: '<out>/dictionary.json' };
  const view = { name: 'view', flags: [{ name: '--from', type: 'path', description: '' }], network: [], sideEffects: 'none', remoteEffects: 'none', values: 'real', requires: [{ command: 'scan', through: '--from', description: '' }], files: [{ path: '<from>/dictionary.json', mode: 'none', from: 'scan', values: 'local-only', description: '' }], redactWith: '<from>/dictionary.json' };
  const ok = { name: 't', commands: [scan, view] };
  assert.deepEqual(crossCheck(ok, 'x'), []);
  const one = (patch, i = 1) => crossCheck({ name: 't', commands: ok.commands.map((c, j) => (j === i ? { ...c, ...patch } : c)) }, 'x').join('\n');
  assert.match(one({ requires: [{ command: 'nope', through: '--from', description: '' }] }), /does not have/);
  assert.match(one({ requires: [{ command: 'scan', through: '--out', description: '' }] }), /not one of its flags/);
  assert.match(one({ requires: [] }), /not in requires/);
  assert.match(one({ lifetime: 'until-stopped' }, 0), /runs until stopped/);
  const env = { name: '--env', type: 'path', description: '' };
  const kube = { path: '<env file kubeconfig>', mode: 'read', values: 'local-only', namedIn: '--env', description: '' };
  const envFile = (values) => ({ path: '<env>', mode: 'read', values, description: '' });
  assert.equal(one({ flags: [...scan.flags, env], files: [...scan.files, envFile('local-only'), kube] }, 0), '');
  assert.match(one({ flags: [...scan.flags, env], files: [...scan.files, envFile('real'), kube] }, 0), /whose file is not local-only/);
  assert.match(one({ flags: [...scan.flags, env], files: [...scan.files, kube] }, 0), /no file entry is named by --env/);
  assert.match(one({ files: [...scan.files, kube] }, 0), /namedIn --env, which is not one of its flags/);
  assert.match(one({ redactWith: '<from>/other.json' }), /not one of its files/);
  assert.match(one({ remoteEffects: 'read-only' }), /network is empty/);
  assert.match(one({ remoteEffects: 'none' }, 0), /network lists/);
  assert.match(one({ remoteEffects: 'writes' }, 0), /go together/);
  assert.match(one({ flags: [{ name: '--n', type: 'integer', pattern: '^1$', description: '' }] }, 0), /cannot have a pattern/);
  assert.match(one({ flags: [{ name: '--s', type: 'string', pattern: '^a$', default: 'b', description: '' }] }, 0), /default does not match/);
});
