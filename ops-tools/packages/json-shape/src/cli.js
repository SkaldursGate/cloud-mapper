import { defineTool, intFlag, readInput, parseJson, UsageError } from '@ops-tools/core/cli';
import { shape, toText } from './shape.js';

const USAGE = `usage: <command> | json-shape [options]
  --input <file>          read this file instead of stdin
  --format json|text      text is one line per path (fewest tokens); default json
  --max-distinct <n>      list every value when a path has at most n distinct values (default 5)
  --examples <n>          example values for other string paths (default 3)
  --samples <n>           sample records from the largest array (default 2)
  --max-keys <n>          objects with more keys than this are treated as maps (default 50)
  --pretty                indent the JSON
Values in the output are real: run it through a redact step before a model sees it.`;

export const main = defineTool({
  name: 'json-shape',
  usage: USAGE,
  options: {
    input: { type: 'string' },
    format: { type: 'string' },
    'max-distinct': { type: 'string' },
    examples: { type: 'string' },
    samples: { type: 'string' },
    'max-keys': { type: 'string' },
  },
  async run(values, _positionals, io) {
    const format = values.format ?? 'json';
    if (!['json', 'text'].includes(format)) throw new UsageError('--format must be json or text');
    const doc = parseJson(await readInput(values, io.stdin), 'input');
    const result = shape(doc, {
      maxDistinct: intFlag(values, 'max-distinct', 5, { max: 100 }),
      examples: intFlag(values, 'examples', 3, { max: 20 }),
      samples: intFlag(values, 'samples', 2, { max: 20 }),
      maxKeys: intFlag(values, 'max-keys', 50, { min: 1 }),
    });
    return format === 'text' ? { text: toText(result) } : { output: result };
  },
});
