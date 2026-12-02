// Groups log records into templates locally: variable parts (times, IDs, addresses, numbers) are
// masked, records with the same masked shape are counted together, and near-identical shapes
// are merged. Stack traces stay attached to the line that threw and are folded to the frames
// that matter. The point is fewer tokens: "4,312 × this error" instead of 4,312 lines.

const LEVELS = ['FATAL', 'CRITICAL', 'ERROR', 'WARN', 'WARNING', 'INFO', 'NOTICE', 'DEBUG', 'TRACE'];
const LEVEL_NORMAL = { WARNING: 'WARN', CRITICAL: 'FATAL', NOTICE: 'INFO', ERR: 'ERROR', CRIT: 'FATAL', DBG: 'DEBUG', INF: 'INFO', WRN: 'WARN', EROR: 'ERROR' };
const SEVERITY = { FATAL: 0, ERROR: 1, WARN: 2, INFO: 3, DEBUG: 4, TRACE: 5 };

const TS_PREFIX = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s*/;
const LEVEL_TOKEN = /(?:^|[\s[(|])(FATAL|CRITICAL|ERROR|ERR|EROR|WARN|WARNING|WRN|INFO|INF|NOTICE|DEBUG|DBG|TRACE)(?=[\s\]):|]|$)/i;
// Exception class lines (java.lang.IllegalStateException: …) that loggers print unindented right
// after the event line belong to that event too.
const EXCEPTION_LINE = /^(?:[\w$]+\.)+[\w$]*(?:Exception|Error|Throwable)\b(?::|$)/;
const CONTINUATION = new RegExp(String.raw`^(?:\s+\S|\s*at\s|Caused by:|\.\.\. \d+ more|--- End of|\s*File ".*", line \d+)|${EXCEPTION_LINE.source}`);

// Order matters: specific shapes before the generic number rule.
const MASKS = [
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<TIME>'],
  [/\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<TIME>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>'],
  [/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '<EMAIL>'],
  [/\bhttps?:\/\/[^\s"'<>]+/g, '<URL>'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<IP>'],
  [/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, '<IP>'],
  [/\b(?:0x)?[0-9a-f]{12,}\b/gi, '<HEX>'],
  [/\b[A-Za-z0-9+/_-]{24,}={0,2}(?=\s|$|["',;)])/g, '<TOKEN>'],
  [/(?<![\w<])[-+]?\d+(?:\.\d+)?(?:ms|s|m|h|kb|mb|gb|b|%)?(?![\w>])/gi, '<NUM>'],
];

/** Split raw text into records, attaching continuation lines (stack frames) to the line before. */
export function splitRecords(text) {
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (records.length && CONTINUATION.test(line)) records[records.length - 1].trace.push(line.trim());
    else records.push(parseLine(line));
  }
  return records;
}

function normLevel(raw) {
  if (!raw) return null;
  const up = String(raw).toUpperCase();
  const n = LEVEL_NORMAL[up] ?? up;
  return SEVERITY[n] !== undefined ? n : null;
}

const JSON_MESSAGE = ['message', 'msg', 'log', 'MESSAGE', 'Message', '@m', 'text'];
const JSON_LEVEL = ['level', 'severity', 'lvl', 'LEVEL', 'Level', '@l', 'log.level'];
const JSON_TIME = ['time', 'timestamp', '@timestamp', 'ts', '@t', 'TimeGenerated'];

function pick(obj, keys) {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && typeof obj[k] !== 'object') return obj[k];
  return undefined;
}

function parseLine(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      const message = pick(obj, JSON_MESSAGE);
      if (message !== undefined) {
        const ts = pick(obj, JSON_TIME);
        const stack = typeof obj.stack === 'string' ? obj.stack.split('\n').slice(1).map((s) => s.trim()).filter(Boolean) : [];
        return { time: ts === undefined ? null : String(ts), level: normLevel(pick(obj, JSON_LEVEL)), message: String(message), raw: trimmed, trace: stack };
      }
    } catch { /* not JSON after all */ }
  }
  let rest = line;
  let time = null;
  const ts = TS_PREFIX.exec(rest);
  if (ts) { time = ts[1]; rest = rest.slice(ts[0].length); }
  const lv = LEVEL_TOKEN.exec(rest.slice(0, 40));
  return { time, level: lv ? normLevel(lv[1]) : null, message: rest.trim(), raw: line.trimEnd(), trace: [] };
}

/** Mask the variable parts of a message. */
export function template(message) {
  let t = message;
  for (const [re, label] of MASKS) t = t.replace(re, label);
  return t.replace(/\s+/g, ' ').trim();
}

const FRAMEWORK = /node_modules|node:internal|\(internal\/|^at (?:java|javax|sun|jdk|kotlin|scala)\.|^at (?:System|Microsoft)\.|^at async |site-packages|\/usr\/lib\/python|^File "<frozen|^at Module\.|^at Object\.<anonymous>|reactor\.core|org\.springframework|io\.netty/;

/** Keep the frames from the caller's own code, collapse framework frames into counts. */
export function foldTrace(frames, keep = 5) {
  const out = [];
  let hidden = 0;
  let kept = 0;
  for (const f of frames) {
    const isCause = /^Caused by:|^--- End of/.test(f) || EXCEPTION_LINE.test(f);
    if (isCause || (!FRAMEWORK.test(f) && kept < keep)) {
      if (hidden) { out.push(`… ${hidden} framework frames`); hidden = 0; }
      out.push(f);
      if (!isCause) kept += 1;
    } else hidden += 1;
  }
  if (hidden) out.push(`… ${hidden} more frames`);
  return out;
}

function truncate(s, max) {
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max} chars)` : s;
}

/** Merge templates of the same length that differ in few word positions; those become <*>. */
function mergeSimilar(groups, similarity) {
  const byShape = new Map();
  for (const g of groups.values()) {
    const words = g.template.split(' ');
    const shape = `${words.length}|${g.level ?? ''}`;
    if (!byShape.has(shape)) byShape.set(shape, []);
    byShape.get(shape).push({ g, words });
  }
  const merged = [];
  for (const bucket of byShape.values()) {
    bucket.sort((a, b) => b.g.count - a.g.count);
    const clusters = [];
    for (const item of bucket) {
      let home = null;
      // Bounded: compare with at most 200 clusters per shape so huge, varied inputs stay fast.
      for (const c of clusters.slice(0, 200)) {
        let same = 0;
        for (let i = 0; i < item.words.length; i += 1) if (c.words[i] === item.words[i] || c.words[i] === '<*>') same += 1;
        // The first word is usually the event's name; never merge across it.
        if (c.words[0] === item.words[0] && same / item.words.length >= similarity) { home = c; break; }
      }
      if (!home) { clusters.push({ words: [...item.words], g: { ...item.g, examples: [...item.g.examples] } }); continue; }
      for (let i = 0; i < item.words.length; i += 1) if (home.words[i] !== item.words[i]) home.words[i] = '<*>';
      const h = home.g;
      h.count += item.g.count;
      if (item.g.first && (!h.first || item.g.first < h.first)) h.first = item.g.first;
      if (item.g.last && (!h.last || item.g.last > h.last)) h.last = item.g.last;
      for (const e of item.g.examples) if (h.examples.length < h.maxExamples) h.examples.push(e);
    }
    for (const c of clusters) merged.push({ ...c.g, template: c.words.join(' ') });
  }
  return merged;
}

/**
 * @param {string} text
 * @param {{ examples?: number, top?: number, similarity?: number, maxExampleChars?: number, frames?: number, baseline?: string[] }} [opts]
 */
export function groupLogs(text, opts = {}) {
  const { examples = 2, top = 50, similarity = 0.75, maxExampleChars = 400, frames = 5 } = opts;
  const records = splitRecords(text);
  const groups = new Map();
  const byLevel = {};
  for (const r of records) {
    const lvl = r.level ?? 'NONE';
    byLevel[lvl] = (byLevel[lvl] ?? 0) + 1;
    const exceptionLine = r.trace.length ? ` ⟨trace: ${template(r.trace.find((f) => !/^at |^File /.test(f)) ?? 'frames')}⟩` : '';
    const key = `${r.level ?? ''}|${template(r.message)}${exceptionLine}`;
    let g = groups.get(key);
    if (!g) {
      g = { template: template(r.message) + exceptionLine, level: r.level, count: 0, first: null, last: null, examples: [], maxExamples: examples };
      groups.set(key, g);
    }
    g.count += 1;
    if (r.time) {
      if (!g.first || r.time < g.first) g.first = r.time;
      if (!g.last || r.time > g.last) g.last = r.time;
    }
    if (g.examples.length < examples) {
      const ex = { line: truncate(r.raw, maxExampleChars) };
      if (r.trace.length) ex.trace = foldTrace(r.trace, frames);
      g.examples.push(ex);
    }
  }
  const baseline = opts.baseline ? new Set(opts.baseline) : null;
  const all = mergeSimilar(groups, similarity)
    .map(({ maxExamples, ...g }) => ({
      ...g,
      ...(baseline ? { new: !baseline.has(g.template) } : {}),
      ...(g.first ? {} : { first: undefined, last: undefined }),
    }))
    .sort((a, b) => (SEVERITY[a.level] ?? 9) - (SEVERITY[b.level] ?? 9) || b.count - a.count);
  const shown = all.slice(0, top);
  const hidden = all.slice(top);
  return {
    summary: {
      records: records.length,
      groups: all.length,
      byLevel,
      ...(baseline ? { newGroups: all.filter((g) => g.new).length } : {}),
      ...(hidden.length ? { notShown: { groups: hidden.length, records: hidden.reduce((n, g) => n + g.count, 0) } } : {}),
    },
    groups: shown.map((g) => JSON.parse(JSON.stringify(g))),
  };
}

/** The compact text form: one line per group, examples indented. */
export function toText(result) {
  const s = result.summary;
  const levels = s.byLevel ? ` (${Object.entries(s.byLevel).map(([k, v]) => `${k} ${v}`).join(', ')})` : '';
  const head = s.records !== undefined ? `${s.records} records in ${s.groups} groups` : `${s.groups} top patterns covering ${s.recordsShown} records`;
  const lines = [`${head}${levels}${s.notShown ? `; ${s.notShown.groups} groups with ${s.notShown.records} records not shown` : ''}`];
  for (const g of result.groups) {
    const when = g.first ? ` [${g.first === g.last ? g.first : `${g.first} … ${g.last}`}]` : '';
    lines.push(`${g.count}× ${g.level ?? '-'}${g.new ? ' NEW' : ''} ${g.template}${when}`);
    for (const e of g.examples) {
      lines.push(`    e.g. ${e.line}`);
      for (const f of e.trace ?? []) lines.push(`      ${f}`);
    }
  }
  return lines.join('\n');
}

export { LEVELS };
