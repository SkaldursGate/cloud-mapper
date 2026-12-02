import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { defineTool, durationFlag, intFlag, readText, UsageError, EXIT } from '@ops-tools/core/cli';
import { extractText } from './extract.js';
import { diffLines } from './diff.js';

const USAGE = `usage: page-watch --url <url>... --state <dir> [options]
  --url <url>           page to watch (repeatable)
  --state <dir>         where the last seen text of each page is kept
  --fixture <file>      use this HTML instead of fetching (one --url only)
  --keep-boilerplate    keep nav, header, footer and aside text
  --context <n>         unchanged lines shown before each change (default 1)
  --timeout <duration>  per page (default 20s)
  --max-bytes <n>       refuse pages larger than this (default 5000000)
  --dry-run             compare but do not update the state
  --fail-on-change      exit 4 when any page changed (for a pipeline condition)
The first run for a page records a baseline and reports no change.
Exit codes: 0 ok, 4 changed with --fail-on-change, 1 a page could not be fetched, 2 usage.`;

const stateFile = (dir, url) => join(dir, `${createHash('sha256').update(url).digest('hex').slice(0, 16)}.json`);

async function fetchHtml(url, { timeoutMs, maxBytes, fetchImpl }) {
  const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'page-watch', accept: 'text/html,text/plain;q=0.9' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  if (type && !/html|text\/plain|xml/.test(type)) throw new Error(`not a page (${type.split(';')[0]})`);
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) { await reader.cancel(); throw new Error(`larger than ${maxBytes} bytes`); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function makeMain({ fetchImpl = fetch, now = () => new Date() } = {}) {
  return defineTool({
    name: 'page-watch',
    usage: USAGE,
    options: {
      url: { type: 'string', multiple: true },
      state: { type: 'string' },
      fixture: { type: 'string' },
      'keep-boilerplate': { type: 'boolean' },
      context: { type: 'string' },
      timeout: { type: 'string' },
      'max-bytes': { type: 'string' },
      'dry-run': { type: 'boolean' },
      'fail-on-change': { type: 'boolean' },
    },
    async run(values) {
      const urls = values.url ?? [];
      if (!urls.length) throw new UsageError('give at least one --url');
      if (!values.state) throw new UsageError('give --state <dir>');
      if (values.fixture && urls.length !== 1) throw new UsageError('--fixture works with one --url');
      for (const u of urls) if (!/^https?:\/\//.test(u)) throw new UsageError('--url must start with http:// or https://');
      const timeoutMs = durationFlag(values, 'timeout', 20000);
      const maxBytes = intFlag(values, 'max-bytes', 5_000_000, { min: 1000 });
      const context = intFlag(values, 'context', 1, { max: 10 });
      if (!values['dry-run']) mkdirSync(values.state, { recursive: true });

      const pages = [];
      for (const url of urls) {
        const checkedAt = now().toISOString();
        let html;
        try {
          html = values.fixture ? readText(values.fixture) : await fetchHtml(url, { timeoutMs, maxBytes, fetchImpl });
        } catch (e) {
          // Our own messages and fetch's error names only; never a response body.
          const reason = e?.name === 'TimeoutError' ? 'timed out' : e?.message?.startsWith('HTTP') || e?.message?.startsWith('not a page') || e?.message?.startsWith('larger') ? e.message : (e?.cause?.code ?? e?.name ?? 'fetch failed');
          pages.push({ url, checkedAt, error: reason });
          continue;
        }
        const text = extractText(html, { keepBoilerplate: values['keep-boilerplate'] });
        const hash = createHash('sha256').update(text).digest('hex');
        const file = stateFile(values.state, url);
        const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
        let page;
        if (!previous) page = { url, checkedAt, baseline: true, changed: false, lines: text.split('\n').length, hash };
        else if (previous.hash === hash) page = { url, checkedAt, changed: false, since: previous.checkedAt, hash };
        else page = { url, checkedAt, changed: true, since: previous.checkedAt, hash, ...diffLines(previous.text, text, { context }) };
        if (!values['dry-run'] && (!previous || previous.hash !== hash)) {
          const tmp = `${file}.tmp`;
          writeFileSync(tmp, JSON.stringify({ url, checkedAt, hash, text }));
          renameSync(tmp, file);
        }
        pages.push(page);
      }
      const failed = pages.some((p) => p.error);
      const changed = pages.some((p) => p.changed);
      return {
        output: { changed, pages },
        exit: failed ? EXIT.ERROR : changed && values['fail-on-change'] ? EXIT.FAILED : EXIT.OK,
      };
    },
  });
}

export const main = makeMain();
