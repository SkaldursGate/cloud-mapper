import { defineTool, intFlag, readInput, parseJson, UsageError } from '@ops-tools/core/cli';
import { toYaml } from '@ops-tools/core/yaml';
import { slim } from './slim.js';

const USAGE = `usage: kubectl get <what> -o json | kube-slim [options]
  --input <file>        read this file instead of stdin
  --format yaml|json    default yaml (fewer tokens)
  --raw-status          keep status as it is (default: healthy conditions collapse to a list)
  --max-string <n>      cut longer strings, e.g. embedded config (default 2000)
  --stats               print bytes before and after to stderr
Secret values are always replaced by their length. Events are grouped by object and reason.`;

export const main = defineTool({
  name: 'kube-slim',
  usage: USAGE,
  options: {
    input: { type: 'string' },
    format: { type: 'string' },
    'raw-status': { type: 'boolean' },
    'max-string': { type: 'string' },
    stats: { type: 'boolean' },
  },
  async run(values, _positionals, io) {
    const format = values.format ?? 'yaml';
    if (!['yaml', 'json'].includes(format)) throw new UsageError('--format must be yaml or json');
    const text = await readInput(values, io.stdin);
    const result = slim(parseJson(text, 'input'), { rawStatus: values['raw-status'], maxString: intFlag(values, 'max-string', 2000, { min: 20 }) });
    const out = format === 'yaml' ? toYaml(result) : `${JSON.stringify(result, null, values.pretty ? 2 : 0)}\n`;
    if (values.stats) {
      const before = Buffer.byteLength(text);
      const after = Buffer.byteLength(out);
      io.stderr.write(`kube-slim: ${before} bytes -> ${after} bytes (${Math.round((1 - after / before) * 100)}% smaller)\n`);
    }
    return { text: out };
  },
});
