import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractText, decodeEntities } from '../src/extract.js';
import { diffLines } from '../src/diff.js';
import { makeMain } from '../src/cli.js';

const page = (rows) => `<!doctype html><html><head><title>t</title><style>.x{}</style><script>var a=1</script></head>
<body><nav><a href="/">Home</a> <a href="/docs">Docs</a></nav>
<main><h1>Model deprecations</h1><p>Dates below are final&nbsp;&amp; binding.</p>
<table><tr><th>Model</th><th>Retires</th></tr>${rows.map(([m, d]) => `<tr><td>${m}</td><td>${d}</td></tr>`).join('')}</table>
<!-- hidden note --></main><footer>© 2026</footer></body></html>`;

test('extractText keeps main content as lines and drops chrome', () => {
  assert.equal(extractText(page([['model-a', '2026-12-01'], ['model-b', '2027-01-15']])), [
    '# Model deprecations',
    'Dates below are final & binding.',
    'Model | Retires',
    'model-a | 2026-12-01',
    'model-b | 2027-01-15',
  ].join('\n'));
  assert.equal(decodeEntities('&#x41;&#66;&rsquo;&bogus;'), 'AB’&bogus;');
  assert.match(extractText('<body><nav>Menu</nav><p>Hi</p></body>', { keepBoilerplate: true }), /Menu/);
});

test('diffLines groups changes into hunks with context', () => {
  const d = diffLines('a\nb\nc\nd\ne', 'a\nb\nX\nd\ne\nf');
  assert.equal(d.added, 2);
  assert.equal(d.removed, 1);
  assert.deepEqual(d.hunks, [
    { context: ['b'], removed: ['c'], added: ['X'] },
    { context: ['e'], removed: [], added: ['f'] },
  ]);
  assert.deepEqual(diffLines('same', 'same').hunks, []);
});

function harness(htmlByCall) {
  let call = 0;
  const fetchImpl = async () => {
    const body = htmlByCall[Math.min(call++, htmlByCall.length - 1)];
    if (body instanceof Error) throw body;
    if (typeof body === 'number') return new Response('nope', { status: body });
    return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  let t = 0;
  const main = makeMain({ fetchImpl, now: () => new Date(Date.UTC(2026, 10, 26, 0, t++)) });
  return async (args) => {
    let out = '';
    const code = await main(args, { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
    return { code, out: JSON.parse(out) };
  };
}

test('baseline, no change, then a change with only the changed lines', async () => {
  const state = mkdtempSync(join(tmpdir(), 'page-watch-'));
  const v1 = page([['model-a', '2026-12-01'], ['model-b', '2027-01-15']]);
  const v2 = page([['model-a', '2026-12-01'], ['model-b', '2027-02-01'], ['model-c', '2027-06-30']]);
  const run = harness([v1, v1, v2, v2]);
  const args = ['--url', 'https://docs.example.test/deprecations', '--state', state];

  const first = await run(args);
  assert.equal(first.code, 0);
  assert.equal(first.out.pages[0].baseline, true);
  assert.equal(first.out.changed, false);

  const second = await run(args);
  assert.equal(second.out.pages[0].changed, false);
  assert.equal(second.out.pages[0].since, '2026-11-26T00:00:00.000Z');

  const third = await run([...args, '--fail-on-change']);
  assert.equal(third.code, 4);
  assert.deepEqual(third.out.pages[0].hunks, [{ context: ['model-a | 2026-12-01'], removed: ['model-b | 2027-01-15'], added: ['model-b | 2027-02-01', 'model-c | 2027-06-30'] }]);

  // The state was updated: the same page again is no change.
  const fourth = await run(args);
  assert.equal(fourth.out.pages[0].changed, false);
  assert.equal(readdirSync(state).length, 1);
});

test('--dry-run leaves the state alone', async () => {
  const state = mkdtempSync(join(tmpdir(), 'page-watch-'));
  const run = harness([page([['a', '1']])]);
  await run(['--url', 'https://x.test/', '--state', state, '--dry-run']);
  const again = await run(['--url', 'https://x.test/', '--state', state]);
  assert.equal(again.out.pages[0].baseline, true);
});

test('fetch failures are reported per page with exit 1, without bodies', async () => {
  const state = mkdtempSync(join(tmpdir(), 'page-watch-'));
  const run = harness([503]);
  const r = await run(['--url', 'https://x.test/', '--state', state]);
  assert.equal(r.code, 1);
  assert.deepEqual(r.out.pages[0].error, 'HTTP 503');
});

test('--fixture reads a file and usage errors exit 2', async () => {
  const state = mkdtempSync(join(tmpdir(), 'page-watch-'));
  const file = join(state, 'p.html');
  writeFileSync(file, page([['a', '1']]));
  const run = harness([]);
  assert.equal((await run(['--url', 'https://x.test/', '--state', join(state, 's'), '--fixture', file])).out.pages[0].baseline, true);
  const main = makeMain();
  const quiet = { stdout: { write: () => {} }, stderr: { write: () => {} } };
  assert.equal(await main(['--state', state], quiet), 2);
  assert.equal(await main(['--url', 'file:///etc/passwd', '--state', state], quiet), 2);
});
