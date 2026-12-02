import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dictionaryToJson, dictionaryFromJson, tokenFileToJson, tokenFileFromJson, scrubText, LeakError,
} from '../../src/scrub/index.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const SCRUB = join(SRC, 'scrub');
const specifiers = (file) => [...readFileSync(file, 'utf8')
  .matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
const jsFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  (e.isDirectory() ? jsFiles(join(dir, e.name)) : e.name.endsWith('.js') ? [join(dir, e.name)] : []));

// scrub is copied whole into ops-tools; it can only take Node built-ins and itself along.
test('scrub imports only Node built-ins and its own files', () => {
  for (const file of jsFiles(SCRUB)) {
    for (const s of specifiers(file)) {
      const inside = !s.startsWith('node:') && resolve(dirname(file), s).startsWith(SCRUB);
      assert.ok(s.startsWith('node:') || inside, `${relative(SRC, file)} imports ${s}`);
    }
  }
});

test('the rest of cloud-mapper reaches scrub only through its index', () => {
  for (const file of jsFiles(SRC).filter((f) => !f.startsWith(SCRUB))) {
    for (const s of specifiers(file).filter((x) => x.startsWith('.'))) {
      const target = resolve(dirname(file), s);
      if (target.startsWith(SCRUB)) assert.equal(target, join(SCRUB, 'index.js'), `${relative(SRC, file)} imports ${s}`);
    }
  }
});

test('dictionary.json and token.json read back to what was written', () => {
  const dict = new Map([['kv-demo', 'NAME_SECRET_STORE'], ['agw-demo-prod.example', 'HOST_GATEWAY']]);
  const json = dictionaryToJson(dict);
  assert.deepEqual(Object.keys(json), ['agw-demo-prod.example', 'kv-demo'], 'longest value first');
  assert.deepEqual(dictionaryFromJson(JSON.parse(JSON.stringify(json))), new Map([...dict].reverse()));
  assert.throws(() => dictionaryFromJson(['x']), /JSON object/);

  const key = Buffer.alloc(32, 5);
  const file = tokenFileToJson({ key, runId: 'run-1' });
  assert.deepEqual(file, { key: '05'.repeat(32), runId: 'run-1' });
  const back = tokenFileFromJson(JSON.parse(JSON.stringify(file)));
  assert.ok(back.key.equals(key));
  assert.equal(back.runId, 'run-1');
  assert.throws(() => tokenFileFromJson({ key: 'abc', runId: 'x' }), /64-character/);
});

test('scrubText tokenizes and refuses to return text with a value it missed', () => {
  const dict = new Map([['kv-demo', 'NAME_SECRET_STORE']]);
  const run = { key: Buffer.alloc(32, 5), runId: 'run-1' };
  const { text, mapping } = scrubText('vault kv-demo is slow', dict, run);
  assert.match(text, /^vault \[NAME_SECRET_STORE_[0-9a-f]{8}\] is slow$/);
  assert.equal(scrubText('KV-DEMO', dict, run).text, text.slice(6, -8), 'same run, same token, any spelling');
  assert.equal([...mapping.values()][0], 'kv-demo');
  assert.throws(() => scrubText('from 10.20.4.10', dict, run), LeakError);
});
