import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shape, toText } from '../src/shape.js';
import { main } from '../src/cli.js';

// An invented API response: 300 records with a status enum, numbers, optional fields and a map.
const DOC = {
  nextLink: null,
  value: Array.from({ length: 300 }, (_, i) => ({
    id: `res-${i}`,
    status: ['Succeeded', 'Succeeded', 'Failed'][i % 3],
    durationMs: 100 + i,
    enabled: i % 2 === 0,
    tags: { env: 'test' },
    ...(i % 10 === 0 ? { error: { code: 'Timeout', message: 'x'.repeat(250) } } : {}),
    zones: i % 4 === 0 ? ['1', '2'] : [],
  })),
  byId: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`key-${i}`, { n: i }])),
};

const field = (r, p) => r.fields.find((f) => f.path === p);

test('records path, presence, ranges and enums', () => {
  const r = shape(DOC);
  assert.deepEqual(r.summary.records, { path: '$.value', length: 300 });
  assert.deepEqual(field(r, '$.value[].status').values, { Succeeded: 200, Failed: 100 });
  assert.deepEqual(field(r, '$.value[].durationMs').range, [100, 399]);
  assert.deepEqual(field(r, '$.value[].enabled').values, { true: 150, false: 150 });
  assert.equal(field(r, '$.value[].error').present, '30/300');
  assert.deepEqual(field(r, '$.value[].zones').length, [0, 2]);
  const ids = field(r, '$.value[].id');
  assert.equal(ids.distinct, 300);
  assert.deepEqual(ids.examples, ['res-0', 'res-1', 'res-2']);
  assert.deepEqual(field(r, '$.value[].error.message').stringLength, 250);
  assert.equal(field(r, '$.nextLink').types, 'null');
});

test('objects with many keys are treated as maps', () => {
  const r = shape(DOC);
  assert.equal(field(r, '$.byId').mapKeys, 80);
  assert.deepEqual(field(r, '$.byId{*}.n').range, [0, 79]);
  assert.equal(r.fields.some((f) => f.path.includes('key-')), false);
});

test('samples are trimmed and the output is a fraction of the input', () => {
  const r = shape(DOC);
  assert.equal(r.samples.length, 2);
  assert.match(r.samples[0].error.message, /…\(\+50\)$/);
  const text = toText(r);
  assert.ok(text.length < JSON.stringify(DOC).length / 10, `${text.length}`);
  assert.match(text, /^\$\.value\[\]\.status: string, values "Succeeded"×200 "Failed"×100$/m);
});

test('a single value prints as a range of one', () => {
  const r = shape({ a: 1, b: 'x' });
  assert.equal(field(r, '$.a').range, 1);
  assert.equal(r.samples, undefined);
});

test('cli handles bad input without echoing it', async () => {
  let err = '';
  const io = { stdin: '{"token": abc', stdout: { write: () => {} }, stderr: { write: (s) => { err += s; } } };
  assert.equal(await main([], io), 1);
  assert.doesNotMatch(err, /abc/);
  let out = '';
  assert.equal(await main(['--format', 'text'], { stdin: JSON.stringify(DOC), stdout: { write: (s) => { out += s; } }, stderr: io.stderr }), 0);
  assert.match(out, /records at \$\.value/);
});

test('undefined options keep their defaults', () => {
  const r = shape(DOC, { samples: undefined, maxDistinct: undefined });
  assert.equal(r.samples.length, 2);
  assert.deepEqual(field(r, '$.value[].status').values, { Succeeded: 200, Failed: 100 });
});
