// Describes a large JSON document instead of repeating it: every path with its types, how often
// it is present, its value range or its few distinct values, plus a couple of sample items. An
// agent learns what the data looks like and can then ask for exactly the rows it needs.

const DISTINCT_CAP = 1000;

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

function cut(s, max) {
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max})` : s;
}

function childPath(path, key) {
  return /^[A-Za-z_$][\w$-]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/** Objects with very many distinct keys are maps (IDs → records), not records: collapse their keys. */
function findMaps(doc, maxKeys) {
  const keys = new Map();
  const walk = (v, path) => {
    if (Array.isArray(v)) { for (const x of v) walk(x, `${path}[]`); return; }
    if (v && typeof v === 'object') {
      let set = keys.get(path);
      if (!set) keys.set(path, (set = new Set()));
      for (const [k, x] of Object.entries(v)) {
        if (set.size <= maxKeys) set.add(k);
        walk(x, childPath(path, k));
      }
    }
  };
  walk(doc, '$');
  return new Set([...keys].filter(([, s]) => s.size > maxKeys).map(([p]) => p));
}

function collect(doc, maps) {
  const stats = new Map();
  const get = (path, parent) => {
    let s = stats.get(path);
    if (!s) stats.set(path, (s = { parent, seen: 0, objects: 0, types: {}, distinct: new Map(), overflow: false }));
    return s;
  };
  const walk = (v, path, parent) => {
    const s = get(path, parent);
    s.seen += 1;
    const t = typeOf(v);
    s.types[t] = (s.types[t] ?? 0) + 1;
    if (t === 'object') {
      s.objects += 1;
      if (maps.has(path)) {
        s.mapKeys = (s.mapKeys ?? 0) + Object.keys(v).length;
        for (const x of Object.values(v)) walk(x, `${path}{*}`, null);
      } else {
        for (const [k, x] of Object.entries(v)) walk(x, childPath(path, k), path);
      }
    } else if (t === 'array') {
      s.lenMin = Math.min(s.lenMin ?? Infinity, v.length);
      s.lenMax = Math.max(s.lenMax ?? 0, v.length);
      for (const x of v) walk(x, `${path}[]`, null);
    } else {
      if (t === 'number') { s.min = Math.min(s.min ?? Infinity, v); s.max = Math.max(s.max ?? -Infinity, v); }
      if (t === 'string') { s.lenMinS = Math.min(s.lenMinS ?? Infinity, v.length); s.lenMaxS = Math.max(s.lenMaxS ?? 0, v.length); }
      if (t !== 'null') {
        const key = JSON.stringify(v);
        if (s.distinct.has(key)) s.distinct.set(key, s.distinct.get(key) + 1);
        else if (s.distinct.size < DISTINCT_CAP) s.distinct.set(key, 1);
        else s.overflow = true;
      }
    }
  };
  walk(doc, '$', null);
  return stats;
}

function describe(path, s, stats, opts) {
  const out = { path, types: Object.keys(s.types).length === 1 ? Object.keys(s.types)[0] : s.types };
  if (s.parent !== null && stats.get(s.parent)) {
    const parentObjects = stats.get(s.parent).objects;
    if (s.seen < parentObjects) out.present = `${s.seen}/${parentObjects}`;
  }
  if (s.seen > 1) out.count = s.seen;
  if (s.types.null && Object.keys(s.types).length > 1) out.nulls = s.types.null;
  if (s.lenMax !== undefined) out.length = s.lenMin === s.lenMax ? s.lenMin : [s.lenMin, s.lenMax];
  if (s.mapKeys !== undefined) out.mapKeys = s.mapKeys;
  if (s.min !== undefined) out.range = s.min === s.max ? s.min : [s.min, s.max];
  if (s.distinct.size) {
    const scalars = (s.types.string ?? 0) + (s.types.number ?? 0) + (s.types.boolean ?? 0);
    if (!s.overflow && s.distinct.size <= opts.maxDistinct && s.distinct.size < scalars) {
      out.values = Object.fromEntries([...s.distinct].sort((a, b) => b[1] - a[1]).map(([k, n]) => [cut(String(JSON.parse(k)), opts.maxChars), n]));
    } else {
      out.distinct = s.overflow ? `>${DISTINCT_CAP}` : s.distinct.size;
      if (s.types.string) {
        out.examples = [...s.distinct.keys()].slice(0, opts.examples).map((k) => cut(String(JSON.parse(k)), opts.maxChars));
      }
    }
    if (s.lenMaxS > opts.maxChars) out.stringLength = s.lenMinS === s.lenMaxS ? s.lenMaxS : [s.lenMinS, s.lenMaxS];
  }
  return out;
}

/** Shorten a sample: long strings cut, long arrays trimmed, deep nesting elided. */
function trimSample(v, depth, opts) {
  if (typeof v === 'string') return cut(v, opts.sampleChars);
  if (Array.isArray(v)) {
    if (depth >= opts.sampleDepth) return `[array of ${v.length}]`;
    const head = v.slice(0, 3).map((x) => trimSample(x, depth + 1, opts));
    return v.length > 3 ? [...head, `…(+${v.length - 3} more)`] : head;
  }
  if (v && typeof v === 'object') {
    if (depth >= opts.sampleDepth) return `{object with ${Object.keys(v).length} keys}`;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimSample(x, depth + 1, opts)]));
  }
  return v;
}

/** The longest array within the first two levels: usually the records. */
function mainArray(doc) {
  const candidates = [['$', doc]];
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    for (const [k, v] of Object.entries(doc)) {
      candidates.push([childPath('$', k), v]);
      if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k2, v2] of Object.entries(v)) candidates.push([childPath(childPath('$', k), k2), v2]);
    }
  }
  return candidates.filter(([, v]) => Array.isArray(v)).sort((a, b) => b[1].length - a[1].length)[0];
}

/**
 * @param {unknown} doc
 * @param {{ maxDistinct?: number, examples?: number, samples?: number, maxChars?: number, maxKeys?: number, sampleChars?: number, sampleDepth?: number }} [options]
 */
export function shape(doc, options = {}) {
  // Options left undefined (an optional MCP argument, say) keep their defaults.
  const given = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
  const opts = { maxDistinct: 5, examples: 3, samples: 2, maxChars: 80, maxKeys: 50, sampleChars: 200, sampleDepth: 4, ...given };
  const maps = findMaps(doc, opts.maxKeys);
  const stats = collect(doc, maps);
  const fields = [...stats].map(([path, s]) => describe(path, s, stats, opts));
  const result = { summary: { bytes: Buffer.byteLength(JSON.stringify(doc)), paths: fields.length }, fields };
  const main = mainArray(doc);
  if (main && opts.samples > 0) {
    result.summary.records = { path: main[0], length: main[1].length };
    result.samples = main[1].slice(0, opts.samples).map((x) => trimSample(x, 0, opts));
  }
  return result;
}

/** One line per path. */
export function toText(result) {
  const lines = [`${result.summary.bytes} bytes, ${result.summary.paths} paths${result.summary.records ? `, ${result.summary.records.length} records at ${result.summary.records.path}` : ''}`];
  for (const f of result.fields) {
    const parts = [typeof f.types === 'string' ? f.types : Object.entries(f.types).map(([t, n]) => `${t}×${n}`).join('|')];
    if (f.present) parts.push(`present ${f.present}`);
    if (f.length !== undefined) parts.push(`len ${Array.isArray(f.length) ? f.length.join('–') : f.length}`);
    if (f.mapKeys !== undefined) parts.push(`map, ${f.mapKeys} keys`);
    if (f.range !== undefined) parts.push(`range ${Array.isArray(f.range) ? f.range.join('…') : f.range}`);
    if (f.values) parts.push(`values ${Object.entries(f.values).map(([v, n]) => `${JSON.stringify(v)}×${n}`).join(' ')}`);
    if (f.distinct !== undefined) parts.push(`${f.distinct} distinct${f.examples ? `, e.g. ${f.examples.map((e) => JSON.stringify(e)).join(' ')}` : ''}`);
    lines.push(`${f.path}: ${parts.join(', ')}`);
  }
  if (result.samples) {
    lines.push('samples:');
    for (const s of result.samples) lines.push(`  ${JSON.stringify(s)}`);
  }
  return lines.join('\n');
}
