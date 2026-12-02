// Deterministic checks on a JSON document, usually an agent's output between two pipeline steps:
// does it match a JSON Schema, does it match a golden file. Results name paths and rules, never
// the document's values (unless asked), so the check itself can be logged anywhere.

import Ajv2020 from 'ajv/dist/2020.js';
import AjvDraft7 from 'ajv';

/**
 * Find the JSON in an agent's text: the whole text, else the first ```json fence, else the first
 * balanced {...} or [...] that parses. Returns undefined when there is none.
 */
export function extractJson(text) {
  const attempt = (s) => { try { return { value: JSON.parse(s) }; } catch { return undefined; } };
  const whole = attempt(text.trim());
  if (whole) return whole.value;
  for (const m of text.matchAll(/```(?:json|JSON)?\s*\n([\s\S]*?)```/g)) {
    const r = attempt(m[1].trim());
    if (r) return r.value;
  }
  for (let i = 0; i < text.length; i += 1) {
    const open = text[i];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inString = false;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (ch === '\\') j += 1;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === open) depth += 1;
      else if (ch === close && --depth === 0) {
        const r = attempt(text.slice(i, j + 1));
        if (r) return r.value;
        break;
      }
    }
  }
  return undefined;
}

/** Validate against a JSON Schema (draft 2020-12 by default, draft-07 when the schema says so). */
export function checkSchema(doc, schema) {
  const draft7 = typeof schema?.$schema === 'string' && schema.$schema.includes('draft-07');
  const AjvClass = draft7 ? AjvDraft7 : Ajv2020;
  const ajv = new AjvClass({ allErrors: true, strict: false });
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    return [{ path: '', rule: 'schema', message: `the schema itself is invalid: ${e.message.split('\n')[0]}` }];
  }
  if (validate(doc)) return [];
  // ajv messages quote the schema (allowed values, patterns), not the document.
  return validate.errors.map((e) => ({
    path: e.instancePath || '/',
    rule: e.keyword,
    message: e.keyword === 'additionalProperties' ? `has unexpected property ${JSON.stringify(e.params.additionalProperty)}` : e.message,
  }));
}

const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const escape = (k) => String(k).replace(/~/g, '~0').replace(/\//g, '~1');

function ignored(path, patterns) {
  const parts = path.split('/');
  return patterns.some((p) => {
    const q = p.split('/');
    if (q.length > parts.length) return false;
    return q.every((seg, i) => seg === '*' || seg === parts[i]);
  });
}

/** Compare with a golden document. Paths are JSON Pointers; `*` in --ignore matches any one segment. */
export function checkGolden(doc, golden, { ignore = [], showValues = false } = {}) {
  const diffs = [];
  const value = (v) => (showValues ? { value: v } : {});
  const walk = (a, b, path) => {
    if (ignored(path, ignore)) return;
    const ta = typeName(a);
    const tb = typeName(b);
    if (ta !== tb) { diffs.push({ path: path || '/', rule: 'type', message: `is ${ta}, expected ${tb}`, ...value(a) }); return; }
    if (ta === 'array') {
      if (a.length !== b.length) diffs.push({ path: path || '/', rule: 'length', message: `has ${a.length} items, expected ${b.length}` });
      for (let i = 0; i < Math.min(a.length, b.length); i += 1) walk(a[i], b[i], `${path}/${i}`);
      return;
    }
    if (ta === 'object') {
      for (const k of Object.keys(b)) {
        if (!(k in a)) { if (!ignored(`${path}/${escape(k)}`, ignore)) diffs.push({ path: `${path}/${escape(k)}`, rule: 'missing', message: 'is missing' }); }
        else walk(a[k], b[k], `${path}/${escape(k)}`);
      }
      for (const k of Object.keys(a)) if (!(k in b) && !ignored(`${path}/${escape(k)}`, ignore)) diffs.push({ path: `${path}/${escape(k)}`, rule: 'extra', message: 'is not in the golden file' });
      return;
    }
    if (a !== b) diffs.push({ path: path || '/', rule: 'value', message: 'differs from the golden file', ...value(a), ...(showValues ? { expected: b } : {}) });
  };
  walk(doc, golden, '');
  return diffs;
}
