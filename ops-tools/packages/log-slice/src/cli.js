import { defineTool, durationFlag, intFlag, readInput, readJson, readText, UsageError } from '@ops-tools/core/cli';
import { getAzureToken, RESOURCES } from '@ops-tools/core/azure';
import { groupLogs, toText } from './group.js';
import { buildQuery, runQuery, tableRows, patternsFrom } from './query.js';

const USAGE = `usage: log-slice group [--input <file>|-] [options]
       log-slice query --workspace <id> (--query <kql> | --query-file <file>) [options]

group: reads log text (plain lines, or JSON lines with a message field) and groups it into templates
  --examples <n>        example records per group (default 2)
  --top <n>             groups to print (default 50); the rest are counted
  --similarity <0-1>    how alike two shapes must be to merge (default 0.75)
  --frames <n>          own-code stack frames kept per trace (default 5)
  --baseline <file>     an earlier group output; groups not in it are marked new

query: has Log Analytics group the rows itself with KQL reduce; only top patterns come back
  --workspace <id>      Log Analytics workspace (customer) ID
  --query <kql>         rows to group, e.g. "ContainerLogV2 | where PodNamespace == 'web'"
  --query-file <file>   the same, read from a file
  --column <name>       the text column (default Message; ContainerLogV2 uses LogMessage)
  --since <duration>    time window, e.g. 6h (default 1h)
  --threshold <0-1>     reduce's similarity threshold (default 0.1)
  --top <n>             patterns to return (default 50)
  --fixture <file>      read a saved query API response instead of calling Azure

both:
  --format json|text    text is one line per group (fewest tokens); default json
  --pretty              indent the JSON
Output carries real log text: run it through a redact step before a model sees it.`;

function number01(values, name, fallback) {
  if (values[name] === undefined) return fallback;
  const n = Number(values[name]);
  if (!(n > 0 && n < 1)) throw new UsageError(`--${name} must be between 0 and 1`);
  return n;
}

export const main = defineTool({
  name: 'log-slice',
  usage: USAGE,
  positionals: true,
  options: {
    input: { type: 'string' },
    examples: { type: 'string' },
    top: { type: 'string' },
    similarity: { type: 'string' },
    frames: { type: 'string' },
    baseline: { type: 'string' },
    workspace: { type: 'string' },
    query: { type: 'string' },
    'query-file': { type: 'string' },
    column: { type: 'string' },
    since: { type: 'string' },
    threshold: { type: 'string' },
    fixture: { type: 'string' },
    format: { type: 'string' },
  },
  async run(values, positionals, io) {
    const [command, ...extra] = positionals;
    if (extra.length) throw new UsageError('unexpected arguments');
    const format = values.format ?? 'json';
    if (!['json', 'text'].includes(format)) throw new UsageError('--format must be json or text');
    const top = intFlag(values, 'top', 50, { min: 1, max: 10000 });

    let result;
    if (command === 'group') {
      let baseline;
      if (values.baseline) {
        const prev = readJson(values.baseline);
        if (!Array.isArray(prev?.groups)) throw new UsageError('--baseline must be an earlier log-slice group JSON output');
        baseline = prev.groups.map((g) => g.template);
      }
      result = groupLogs(await readInput(values, io.stdin), {
        examples: intFlag(values, 'examples', 2, { max: 20 }),
        top,
        similarity: number01(values, 'similarity', 0.75),
        frames: intFlag(values, 'frames', 5, { max: 100 }),
        baseline,
      });
    } else if (command === 'query') {
      if (!values.workspace && !values.fixture) throw new UsageError('query needs --workspace');
      const base = values.query ?? (values['query-file'] ? readText(values['query-file']) : undefined);
      if (!base) throw new UsageError('query needs --query or --query-file');
      const query = buildQuery({ base, column: values.column ?? 'Message', threshold: number01(values, 'threshold', 0.1), top });
      const body = values.fixture
        ? readJson(values.fixture)
        : await runQuery({ workspace: values.workspace, query, timespanMs: durationFlag(values, 'since', 3600e3), token: await getAzureToken(RESOURCES.logAnalytics) });
      result = patternsFrom(tableRows(body));
    } else {
      throw new UsageError('first argument must be group or query');
    }
    return format === 'text' ? { text: toText(result) } : { output: result };
  },
});
