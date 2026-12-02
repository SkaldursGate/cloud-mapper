import { defineTool, readInput, readJson, UsageError, EXIT } from '@ops-tools/core/cli';
import { extractJson, checkSchema, checkGolden } from './check.js';

const USAGE = `usage: json-assert (--schema <file> | --golden <file>)... [options]
  --input <file>          read this file instead of stdin
  --schema <file>         JSON Schema to validate against (2020-12, or draft-07 if it says so)
  --golden <file>         expected document; differences are listed by path
  --ignore <pointer>      JSON Pointer to skip in the golden comparison; * matches one segment (repeatable)
  --extract               find the JSON inside text (a fenced block or the first object/array),
                          for agent output that wraps JSON in prose
  --show-values           include differing values in golden results (off: results carry no values)
  --emit                  on success print the (extracted) document instead of the result,
                          so the next pipeline step gets clean JSON
Exit codes: 0 all checks pass, 4 a check failed or no JSON was found, 2 usage, 1 other.`;

export const main = defineTool({
  name: 'json-assert',
  usage: USAGE,
  options: {
    input: { type: 'string' },
    schema: { type: 'string' },
    golden: { type: 'string' },
    ignore: { type: 'string', multiple: true },
    extract: { type: 'boolean' },
    'show-values': { type: 'boolean' },
    emit: { type: 'boolean' },
  },
  async run(values, _positionals, io) {
    if (!values.schema && !values.golden) throw new UsageError('give --schema, --golden or both');
    const text = await readInput(values, io.stdin);
    let doc;
    if (values.extract) doc = extractJson(text);
    else {
      try { doc = JSON.parse(text); } catch { doc = undefined; }
    }
    if (doc === undefined) {
      return { output: { ok: false, checked: [], errors: [{ path: '', rule: 'json', message: values.extract ? 'no JSON found in the input' : 'input is not valid JSON (try --extract)' }] }, exit: EXIT.FAILED };
    }
    const checked = [];
    const errors = [];
    if (values.schema) {
      checked.push('schema');
      for (const e of checkSchema(doc, readJson(values.schema))) errors.push({ check: 'schema', ...e });
    }
    if (values.golden) {
      checked.push('golden');
      for (const e of checkGolden(doc, readJson(values.golden), { ignore: values.ignore ?? [], showValues: values['show-values'] })) errors.push({ check: 'golden', ...e });
    }
    const ok = errors.length === 0;
    if (ok && values.emit) return { output: doc };
    return { output: { ok, checked, errors }, exit: ok ? EXIT.OK : EXIT.FAILED };
  },
});
