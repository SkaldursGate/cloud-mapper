import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractJson, checkSchema, checkGolden } from '../src/check.js';
import { main } from '../src/cli.js';

const SCHEMA = {
  type: 'object',
  required: ['verdict', 'confidence'],
  additionalProperties: false,
  properties: {
    verdict: { enum: ['root-cause-found', 'needs-more'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    evidence: { type: 'array', items: { type: 'string' } },
  },
};

test('extractJson finds JSON in agent prose', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('Here you go:\n```json\n{"a": 2}\n```\nThanks'), { a: 2 });
  assert.deepEqual(extractJson('The result is {"a": "has } brace", "b": [1]} as asked.'), { a: 'has } brace', b: [1] });
  assert.deepEqual(extractJson('list: [1, 2, 3].'), [1, 2, 3]);
  assert.equal(extractJson('no json {here'), undefined);
});

test('checkSchema reports paths and rules, not document values', () => {
  assert.deepEqual(checkSchema({ verdict: 'needs-more', confidence: 0.4 }, SCHEMA), []);
  const errors = checkSchema({ verdict: 'secret-value-xyz', confidence: 2, extra: 'p@ss' }, SCHEMA);
  const rules = errors.map((e) => `${e.path} ${e.rule}`).sort();
  assert.deepEqual(rules, ['/ additionalProperties', '/confidence maximum', '/verdict enum']);
  assert.doesNotMatch(JSON.stringify(errors), /secret-value-xyz|p@ss/);
});

test('checkSchema supports draft-07 and reports a broken schema', () => {
  const d7 = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', required: ['x'] };
  assert.equal(checkSchema({}, d7)[0].rule, 'required');
  assert.equal(checkSchema({}, { type: 'nope' })[0].rule, 'schema');
});

test('checkGolden lists differences by pointer, honouring ignores', () => {
  const golden = { id: 'a', items: [{ n: 1, at: 't1' }, { n: 2, at: 't2' }], meta: { v: 1 } };
  const doc = { id: 'b', items: [{ n: 1, at: 'x' }, { n: '2', at: 'y' }], meta: { v: 1, extra: true } };
  const diffs = checkGolden(doc, golden, { ignore: ['/items/*/at'] });
  assert.deepEqual(diffs.map((d) => `${d.path} ${d.rule}`), ['/id value', '/items/1/n type', '/meta/extra extra']);
  assert.equal(diffs[0].value, undefined);
  assert.equal(checkGolden(doc, golden, { showValues: true })[0].value, 'b');
  assert.deepEqual(checkGolden({ a: [1] }, { a: [1, 2] }).map((d) => d.rule), ['length']);
  assert.deepEqual(checkGolden({}, { 'a/b': 1 }).map((d) => d.path), ['/a~1b']);
});

test('cli: exit 0 on pass, 4 on failure, --emit passes clean JSON on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'json-assert-'));
  const schema = join(dir, 'schema.json');
  writeFileSync(schema, JSON.stringify(SCHEMA));
  const run = async (args, stdin) => {
    let out = '';
    const code = await main(args, { stdin, stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
    return { code, out: out ? JSON.parse(out) : null };
  };
  const prose = 'Analysis done.\n```json\n{"verdict":"needs-more","confidence":0.3}\n```';
  assert.deepEqual(await run(['--schema', schema, '--extract', '--emit'], prose), { code: 0, out: { verdict: 'needs-more', confidence: 0.3 } });
  const bad = await run(['--schema', schema], '{"verdict":"maybe","confidence":0.3}');
  assert.equal(bad.code, 4);
  assert.equal(bad.out.errors[0].check, 'schema');
  const notJson = await run(['--schema', schema], prose);
  assert.equal(notJson.code, 4);
  assert.match(notJson.out.errors[0].message, /try --extract/);
  assert.equal((await run([], '{}')).code, 2);
});
