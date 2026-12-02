import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, COMMAND_FLAGS } from '../src/cli.js';
import { FIXTURES } from './helpers.js';

// tool.json (ops-tools' shared schema, schemas/tool.schema.json there) is what a pipeline builder
// reads instead of this code, so it must not drift from what the CLI accepts and writes.
const root = join(FIXTURES, '..', '..');
const manifest = JSON.parse(readFileSync(join(root, 'tool.json'), 'utf8'));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const command = (name) => manifest.commands.find((c) => c.name === name);
const flag = (cmd, name) => command(cmd).flags.find((f) => f.name === name);

const quiet = () => ({ stdout: { write() {} }, stderr: { write() {} } });
const run = (args) => main(args, quiet());
const REQUIRED = {
  scan: ['--env', join(FIXTURES, 'env-demo.json'), '--fixture', join(FIXTURES, 'azure-demo.json')],
  mark: ['--from', 'x', '--requests', 'x'],
  diff: ['--from', 'x', '--against', 'y'],
};
const REQUIRED_FLAGS = { scan: ['--env'], mark: ['--from', '--requests'], diff: ['--from', '--against'] };
// Commands whose stdout is the map (tokenized or real); the others print counts or a URL.
const MAP_OUTPUT = ['scan', 'view', 'changes', 'render', 'diff'];

test('the manifest names this package, its version and its bin', () => {
  assert.equal(manifest.name, pkg.name);
  assert.equal(manifest.version, pkg.version);
  assert.ok(pkg.bin[manifest.bin], `package.json has no bin "${manifest.bin}"`);
  assert.deepEqual(manifest.runtime, { node: pkg.engines.node, entry: pkg.bin[manifest.bin] });
  assert.deepEqual(manifest.commands.map((c) => c.name), Object.keys(COMMAND_FLAGS));
});

test('every command that reads a saved scan says it needs scan first, and only scan reaches off the machine', () => {
  for (const c of manifest.commands) {
    assert.equal(c.stderr.values, 'none', c.name);
    assert.equal(c.remoteEffects, c.name === 'scan' ? 'read-only' : 'none', c.name);
    if (c.name === 'scan') { assert.equal(c.requires, undefined); continue; }
    const through = c.flags.some((f) => f.name === '--against') ? [['scan', '--from'], ['scan', '--against']] : [['scan', '--from']];
    assert.deepEqual(c.requires.map((r) => [r.command, r.through]), through, c.name);
    assert.equal(c.network.length, 0, `${c.name} needs no network`);
  }
});

test('each command lists exactly the flags the CLI accepts, and the CLI refuses any other', async () => {
  for (const c of manifest.commands) {
    assert.deepEqual(c.flags.map((f) => f.name), COMMAND_FLAGS[c.name].map((f) => `--${f}`), c.name);
    assert.equal(await run([c.name, '--not-a-flag', 'x', ...(REQUIRED[c.name] ?? ['--from', 'x'])]), 2, `${c.name} took an unknown flag`);
  }
});

test('required flags are required, and enums are what the CLI enforces', async () => {
  for (const c of manifest.commands) {
    const required = c.flags.filter((f) => f.required).map((f) => f.name);
    assert.deepEqual(required, REQUIRED_FLAGS[c.name] ?? ['--from'], c.name);
    assert.equal(await run([c.name]), 2, `${c.name} without ${required[0]} is a usage error`);
    for (const f of c.flags.filter((x) => x.enum)) {
      assert.equal(await run([c.name, ...(REQUIRED[c.name] ?? ['--from', 'x']), f.name, 'not-in-the-enum']), 2, `${c.name} ${f.name}`);
    }
  }
  assert.deepEqual(flag('scan', '--tokenize').enum, ['self', 'relay']);
  assert.equal(flag('scan', '--tokenize').default, 'self', 'safe by default: real values only when asked for');
  assert.deepEqual(flag('scan', '--view').enum, ['paths', 'all']);
});

test('stdout is tokenized in self mode and real in relay mode, with the dictionary to redact it', () => {
  for (const c of manifest.commands) {
    if (!MAP_OUTPUT.includes(c.name)) {
      assert.equal(c.values, 'none', `${c.name} prints no values`);
      assert.equal(c.redactWith, undefined, c.name);
    } else {
      assert.deepEqual(c.values, { byFlag: '--tokenize', cases: { self: 'tokenized', relay: 'real' } }, c.name);
      assert.match(c.redactWith, /^<(out|from)>\/dictionary\.json$/, c.name);
    }
    assert.deepEqual(Object.keys(c.exitCodes), ['0', '1', '2', '3'], c.name);
    for (const f of c.files ?? []) assert.equal(f.values, 'local-only', `${c.name} ${f.path}: every file here holds real values or keys`);
  }
});

test('scan writes exactly the files the manifest lists for each mode', async () => {
  for (const mode of ['relay', 'self']) {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-mapper-'));
    try {
      assert.equal(await run([...['scan', ...REQUIRED.scan], '--out', dir, '--tokenize', mode]), 0);
      const expected = command('scan').files
        .filter((f) => f.mode !== 'read' && (!f.when || f.when === `--tokenize ${mode}`))
        .map((f) => f.path.replace('<out>/', ''));
      assert.deepEqual(readdirSync(dir).sort(), expected.sort(), mode);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('render says the media type of each --format, and json is the type the viewer plugin accepts', async () => {
  // The map's JSON media type, which a map viewer matches on.
  const MAP_MEDIA_TYPE = 'application/vnd.cloud-mapper.render+json';
  const ct = command('render').stdout.contentType;
  assert.equal(ct.byFlag, '--format');
  assert.deepEqual(Object.keys(ct.cases).sort(), [...flag('render', '--format').enum].sort(), 'a type for every value');
  assert.equal(ct.cases.json, MAP_MEDIA_TYPE);
  assert.equal(ct.cases.html, 'text/html');
  for (const c of manifest.commands) if (c.name !== 'render') assert.equal(c.stdout.contentType, undefined, `${c.name}: no viewer reads it`);
});
