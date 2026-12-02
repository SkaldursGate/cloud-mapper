import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTokenizer, compileDictionary, tokenizeText } from '../src/index.js';

const VECTORS = join(dirname(fileURLToPath(import.meta.url)), 'vectors', 'keyed-placeholders.json');

const KEY = Buffer.alloc(32, 7);

test('the tokenizer matches the relay: the test vectors it generated', () => {
  const vectors = JSON.parse(readFileSync(VECTORS, 'utf8'));
  for (const seq of vectors.sequences) {
    const t = createTokenizer(Buffer.from(vectors.key, 'hex'), vectors.runId);
    for (const c of seq.cases) assert.equal(t.token(c.label, c.value), c.placeholder, `${seq.name}: ${c.label}`);
  }
});

test('every spelling of a dictionary value gets the token of its dictionary spelling', () => {
  const dict = new Map([['agw-demo', 'NAME_GATEWAY']]);
  const { text, mapping } = tokenizeText('agw-demo AGW-DEMO Agw-Demo', compileDictionary(dict), createTokenizer(KEY));
  assert.equal(new Set(text.split(' ')).size, 1);
  assert.match(text, /^\[NAME_GATEWAY_[0-9a-f]{8}\] /);
  assert.deepEqual([...mapping.values()], ['agw-demo']);
});

test('the run id is part of the hash', () => {
  assert.notEqual(createTokenizer(KEY, 'a').token('X', 'v'), createTokenizer(KEY, 'b').token('X', 'v'));
});

test('a different run key gives different tokens', () => {
  assert.notEqual(createTokenizer(KEY).token('X', 'v'), createTokenizer(Buffer.alloc(32, 8)).token('X', 'v'));
});

test('a value matches only as a whole word, never inside a longer IP or name', () => {
  const dict = new Map([['10.20.4.1', 'IP_X'], ['agw', 'NAME_X']]);
  const { text } = tokenizeText('10.20.4.10 agw-demo agw.', compileDictionary(dict), createTokenizer(KEY));
  assert.ok(text.startsWith('10.20.4.10 agw-demo '), text);
  assert.match(text, /\[NAME_X_[0-9a-f]{8}\]\.$/);
});

test('a host wins over the resource name inside it', () => {
  const dict = new Map([['kv-demo', 'NAME_SECRET_STORE'], ['kv-demo.vault.azure.net', 'HOST_SECRET_STORE']]);
  const { text, mapping } = tokenizeText('https://kv-demo.vault.azure.net/secrets/a', compileDictionary(dict), createTokenizer(KEY));
  assert.match(text, /^https:\/\/\[HOST_SECRET_STORE_[0-9a-f]{8}\]\/secrets\/a$/);
  assert.deepEqual([...mapping.values()], ['kv-demo.vault.azure.net']);
});

test('an empty dictionary leaves text alone', () => {
  assert.equal(tokenizeText('abc', compileDictionary(new Map()), createTokenizer(KEY)).text, 'abc');
});
