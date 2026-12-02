import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { template, splitRecords, foldTrace, groupLogs, toText } from '../src/group.js';
import { buildQuery, tableRows, patternsFrom, isoDuration } from '../src/query.js';
import { main } from '../src/cli.js';

// Invented log lines: documentation-range IPs, demo names.
const LOG = [
  '2026-11-26T10:00:01Z INFO request served path=/api/orders/123 status=200 in 12ms',
  '2026-11-26T10:00:02Z INFO request served path=/api/orders/456 status=200 in 9ms',
  '2026-11-26T10:00:03Z ERROR upstream 198.51.100.7:8443 timed out after 30000ms',
  '2026-11-26T10:00:04Z ERROR upstream 198.51.100.9:8443 timed out after 30000ms',
  '2026-11-26T10:00:05Z ERROR unhandled exception for order 9f1c2d3e-0000-4000-8000-000000000001',
  'java.lang.IllegalStateException: pool exhausted',
  '    at com.demo.orders.Pool.take(Pool.java:42)',
  '    at com.demo.orders.Service.handle(Service.java:88)',
  '    at org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:897)',
  '    at org.springframework.web.servlet.DispatcherServlet.doDispatch(DispatcherServlet.java:1067)',
  '2026-11-26T10:00:06Z WARN cache miss for key user-42',
  '{"time":"2026-11-26T10:00:07Z","level":"error","msg":"db connection reset by 203.0.113.4"}',
  '',
].join('\n');

test('template masks times, addresses, IDs and numbers', () => {
  assert.equal(template('upstream 198.51.100.7:8443 timed out after 30000ms'), 'upstream <IP> timed out after <NUM>');
  assert.equal(template('order 9f1c2d3e-0000-4000-8000-000000000001 at 10:00:05'), 'order <UUID> at <TIME>');
  assert.equal(template('mail bob@example.test via https://x.test/a?b=1'), 'mail <EMAIL> via <URL>');
});

test('splitRecords keeps stack frames with the line that threw', () => {
  const r = splitRecords(LOG);
  assert.equal(r.length, 7);
  const ex = r.find((x) => x.message.includes('unhandled'));
  assert.equal(ex.level, 'ERROR');
  assert.equal(ex.time, '2026-11-26T10:00:05Z');
  // The unindented exception line and its frames belong to the ERROR line before them.
  assert.equal(ex.trace.length, 5);
  assert.equal(ex.trace[0], 'java.lang.IllegalStateException: pool exhausted');
  const json = r.find((x) => x.raw.startsWith('{'));
  assert.equal(json.level, 'ERROR');
  assert.equal(json.message, 'db connection reset by 203.0.113.4');
});

test('foldTrace keeps own frames and counts framework frames', () => {
  const folded = foldTrace([
    'at com.demo.A.run(A.java:1)',
    'at org.springframework.x.Y(Y.java:2)',
    'at org.springframework.x.Z(Z.java:3)',
    'at com.demo.B.run(B.java:4)',
    'Caused by: java.io.IOException: reset',
    'at java.base/sun.nio.ch.Net.connect(Net.java:5)',
  ]);
  assert.deepEqual(folded, [
    'at com.demo.A.run(A.java:1)',
    '… 2 framework frames',
    'at com.demo.B.run(B.java:4)',
    'Caused by: java.io.IOException: reset',
    '… 1 more frames',
  ]);
});

test('groupLogs counts per template, errors first, with examples and time range', () => {
  const r = groupLogs(LOG);
  assert.equal(r.summary.records, 7);
  assert.equal(r.summary.byLevel.ERROR, 4);
  const timeouts = r.groups.find((g) => g.template.startsWith('ERROR upstream'));
  assert.equal(timeouts.count, 2);
  assert.equal(timeouts.first, '2026-11-26T10:00:03Z');
  assert.equal(timeouts.last, '2026-11-26T10:00:04Z');
  assert.equal(timeouts.examples.length, 2);
  const served = r.groups.find((g) => g.template.startsWith('INFO request served'));
  assert.equal(served.count, 2);
  assert.equal(r.groups[0].level, 'ERROR');
  const unhandled = r.groups.find((g) => g.template.includes('unhandled'));
  assert.match(unhandled.template, /⟨trace: java\.lang\.IllegalStateException: pool exhausted⟩$/);
  assert.deepEqual(unhandled.examples[0].trace, [
    'java.lang.IllegalStateException: pool exhausted',
    'at com.demo.orders.Pool.take(Pool.java:42)',
    'at com.demo.orders.Service.handle(Service.java:88)',
    '… 2 more frames',
  ]);
});

test('similar shapes merge, differing words become <*>', () => {
  const lines = ['ERROR login failed for alice', 'ERROR login failed for bob', 'ERROR login failed for carol', 'ERROR disk full on sda'];
  const r = groupLogs(lines.join('\n'));
  const login = r.groups.find((g) => g.template.includes('login'));
  assert.equal(login.count, 3);
  assert.equal(login.template, 'ERROR login failed for <*>');
  assert.equal(r.groups.length, 2);
});

test('--top counts what it hides; baseline marks new groups', () => {
  const r = groupLogs(LOG, { top: 2 });
  assert.equal(r.groups.length, 2);
  assert.ok(r.summary.notShown.groups > 0);
  const prev = groupLogs(LOG);
  const next = groupLogs(`${LOG}\n2026-11-26T11:00:00Z ERROR certificate expired for gateway`, { baseline: prev.groups.map((g) => g.template) });
  assert.equal(next.summary.newGroups, 1);
  assert.equal(next.groups.find((g) => g.new).template, 'ERROR certificate expired for gateway');
});

test('text format is one line per group', () => {
  const text = toText(groupLogs(LOG, { examples: 0 }));
  assert.match(text.split('\n')[0], /^7 records in \d+ groups/);
  assert.match(text, /^2× ERROR ERROR upstream <IP> timed out after <NUM> \[2026-11-26T10:00:03Z … 2026-11-26T10:00:04Z\]$/m);
});

test('buildQuery appends reduce and refuses odd column names', () => {
  const q = buildQuery({ base: "ContainerLogV2 | where PodNamespace == 'web';", column: 'LogMessage', threshold: 0.1, top: 20 });
  assert.equal(q, [
    "ContainerLogV2 | where PodNamespace == 'web'",
    '| extend LogSliceText = tostring(LogMessage)',
    '| where isnotempty(LogSliceText)',
    '| reduce by LogSliceText with threshold=0.1',
    '| top 20 by Count desc',
  ].join('\n'));
  assert.throws(() => buildQuery({ base: 'T', column: 'x | take 1', threshold: 0.1, top: 1 }), /column name/);
  assert.equal(isoDuration(6 * 3600e3), 'PT360M');
  assert.equal(isoDuration(2 * 86400e3), 'P2D');
});

test('query mode shapes reduce output; --fixture skips Azure', async () => {
  const body = { tables: [{ name: 'PrimaryResult', columns: [{ name: 'Count' }, { name: 'Pattern' }, { name: 'Representative' }], rows: [[812, 'upstream * timed out', 'upstream 198.51.100.7 timed out'], [3, 'disk full', 'disk full']] }] };
  assert.equal(tableRows(body)[0].Count, 812);
  const shaped = patternsFrom(tableRows(body));
  assert.deepEqual(shaped.summary, { recordsShown: 815, groups: 2, source: 'log-analytics-reduce' });

  const dir = mkdtempSync(join(tmpdir(), 'log-slice-'));
  writeFileSync(join(dir, 'resp.json'), JSON.stringify(body));
  let out = '';
  const io = { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  assert.equal(await main(['query', '--query', 'AppTraces', '--fixture', join(dir, 'resp.json'), '--format', 'text'], io), 0);
  assert.match(out, /^2 top patterns covering 815 records/);
  assert.match(out, /812× - upstream \* timed out/);
});

test('cli group reads stdin and validates arguments', async () => {
  let out = '';
  const io = { stdin: LOG, stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  assert.equal(await main(['group'], io), 0);
  assert.equal(JSON.parse(out).summary.records, 7);
  assert.equal(await main(['nope'], io), 2);
  assert.equal(await main(['group', '--similarity', '2'], io), 2);
  assert.equal(await main(['query', '--query', 'T'], io), 2);
});
