// cloud-mapper scan    --env <env.json> [--since 6h] [--out <dir>] [--view paths|all] [--tokenize relay|self]
//                      [--fixture <rows.json>] [--k8s-fixture <items.json>] [--changes-fixture <rows.json>] [--now <iso>]
// cloud-mapper view    --from <dir> [--requests <file>|-] [--view paths|all] [--tokenize relay|self]
// cloud-mapper changes --from <dir> [--tokenize relay|self]
// cloud-mapper mark    --from <dir> --requests <file>|- [--step <label>] [--now <iso>] [--tokenize relay|self]
// cloud-mapper render  --from <dir> [--against <dir>] [--format html|json|mermaid] [--tokenize relay|self]
// cloud-mapper watch   --from <dir> [--against <dir>] [--port <n>] [--tokenize relay|self]
// cloud-mapper diff    --from <dir> --against <dir> [--format text|json] [--tokenize relay|self]
//
// scan collects, builds the graph and prints the planner view; with --since it also reads recent
// changes (Azure Resource Graph, Kubernetes rollouts) into a "Recent changes" section. view
// re-renders the graph a scan saved in <dir>, adding the subgraphs that `EXPAND node=<key> depth=<n>`
// lines in --requests ask for. changes prints the saved changes as a JSON timeline.
// mark records an agent's `MARK node=|edge=... state=...` lines in <dir>/marks.jsonl; render draws
// the map (viewer page, render JSON or Mermaid) with those findings; watch serves the viewer on
// 127.0.0.1 and updates it as marks arrive. src/output/marks.js and src/render/ hold the details.
// diff compares two snapshots (saved scans) of one environment: nodes and edges added or removed,
// configuration and health changes apart; render and watch --against show it on the map.
// --view paths (default) trims to request paths, their dependencies and one hop; all prints everything.
// self (default): stdout is already tokenized; <out>/mapping.json maps tokens back and <out>/token.json keeps
//   the run key and run id (CANVAS_RUN_ID when set) so later commands use the same tokens. Both stay local.
// relay: stdout has REAL values, for the canvas relay's redact node to tokenize with the dictionary
//   written to <out>/dictionary.json. Never send it anywhere else; the canvas pipeline asks for it explicitly.
// With any fixture flag nothing live is read; --now fixes the end of the change window for replays.
// Exit codes: 0 ok, 2 usage, 3 refused because the leak guard found an untokenized value, 1 other.
// tool.json describes all of this for tools that wire commands together.

import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { Graph } from './graph/graph.js';
import { buildGraph, renderView, renderChangesJson, renderMap, renderDiff } from './scan.js';
import { parseMarkLines, resolveMarks, readMarks } from './output/marks.js';
import { startWatch } from './render/watch.js';
import { collectResourceGraph, collectResourceChanges } from './collectors/azure/resource-graph.js';
import { getArmToken } from './collectors/azure/credentials.js';
import { collectKubernetes } from './collectors/kubernetes/kubectl.js';
import { parseSince } from './util/since.js';
import { tokenFileToJson, tokenFileFromJson, PLACEHOLDER_RE, dictionaryToJson } from './scrub/index.js';

export const USAGE = [
  'usage: cloud-mapper scan --env <env.json> [--since 6h] [--out <dir>] [--view paths|all] [--tokenize relay|self]',
  '                         [--fixture <rows.json>] [--k8s-fixture <items.json>] [--changes-fixture <rows.json>] [--now <iso time>]',
  '       cloud-mapper view --from <dir> [--requests <file>|-] [--view paths|all] [--tokenize relay|self]',
  '       cloud-mapper changes --from <dir> [--tokenize relay|self]',
  '       cloud-mapper mark --from <dir> --requests <file>|- [--step <label>] [--now <iso time>] [--tokenize relay|self]',
  '       cloud-mapper render --from <dir> [--against <dir>] [--format html|json|mermaid] [--tokenize relay|self]',
  '       cloud-mapper watch --from <dir> [--against <dir>] [--port <n>] [--tokenize relay|self]',
  '       cloud-mapper diff --from <dir> --against <dir> [--format text|json] [--tokenize relay|self]',
].join('\n');
const PRIVATE = { mode: 0o600 };
const FIXTURE_FLAGS = ['fixture', 'k8s-fixture', 'changes-fixture'];

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { command };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (!flag.startsWith('--')) throw new UsageError(`unexpected argument "${flag}"`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value`);
    opts[flag.slice(2)] = value;
    i += 1;
  }
  return opts;
}

class UsageError extends Error {}

/** The flags each command accepts, without `--`; tool.json lists the same (test/manifest.test.js). */
export const COMMAND_FLAGS = Object.freeze({
  scan: ['env', 'out', 'since', 'view', 'tokenize', 'fixture', 'k8s-fixture', 'changes-fixture', 'now'],
  view: ['from', 'requests', 'view', 'tokenize'],
  changes: ['from', 'tokenize'],
  mark: ['from', 'requests', 'step', 'now', 'tokenize'],
  render: ['from', 'against', 'format', 'tokenize'],
  watch: ['from', 'against', 'port', 'tokenize'],
  diff: ['from', 'against', 'format', 'tokenize'],
});
const FROM_COMMANDS = ['view', 'changes', 'mark', 'render', 'watch', 'diff'];
const FORMATS = { render: ['html', 'json', 'mermaid'], diff: ['text', 'json'] };

function validate(opts) {
  const ok = ((opts.command === 'scan' && opts.env) || (FROM_COMMANDS.includes(opts.command) && opts.from))
    && (opts.command !== 'mark' || opts.requests) && (opts.command !== 'diff' || opts.against);
  if (!ok) throw new UsageError(USAGE);
  // A misspelt flag must not be ignored: `--tokenise relay` would quietly fall back to a default.
  const unknown = Object.keys(opts).filter((k) => k !== 'command' && !COMMAND_FLAGS[opts.command].includes(k));
  if (unknown.length) throw new UsageError(`${opts.command} does not take --${unknown[0]}\n${USAGE}`);
  if (opts.tokenize && !['relay', 'self'].includes(opts.tokenize)) throw new UsageError('--tokenize must be relay or self');
  if (opts.view && !['paths', 'all'].includes(opts.view)) throw new UsageError('--view must be paths or all');
  if (opts.since) {
    try { parseSince(opts.since); } catch (e) { throw new UsageError(e.message); }
  }
  if (opts.now && Number.isNaN(Date.parse(opts.now))) throw new UsageError('--now must be an ISO time');
  if (opts.format && !FORMATS[opts.command].includes(opts.format)) throw new UsageError(`--format must be ${FORMATS[opts.command].join(', ')}`);
  if (opts.port !== undefined && !(/^\d{1,5}$/.test(opts.port) && Number(opts.port) <= 65535)) throw new UsageError('--port must be 0 to 65535');
  // A step label is written into every mark; keep it a label, not free text.
  if (opts.step !== undefined && !/^[\w .:#-]{1,40}$/.test(opts.step)) throw new UsageError('--step must be up to 40 letters, digits, spaces and . : # - _');
  // Safe by default: real values reach stdout only when relay mode is asked for by name.
  opts.tokenize ??= 'self';
}

// Parse errors quote the input; ours name the file only, since an env file can hold real IDs.
function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`could not read JSON from ${file}`);
  }
}

/** A kubectl List document, or a bare array of objects. */
function listItems(doc) {
  return Array.isArray(doc) ? doc : doc.items ?? [];
}

/**
 * @param {string[]} argv
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown }, untilStopped?: (server: object) => Promise<void> }} [io]
 *   untilStopped: when `watch` returns; by default, on SIGINT or SIGTERM
 */
export async function main(argv, { stdout = process.stdout, stderr = process.stderr, untilStopped = waitForSignal } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
    validate(opts);
  } catch (e) {
    stderr.write(`${e instanceof UsageError ? e.message : USAGE}\n`);
    return 2;
  }

  try {
    if (opts.command === 'watch') return await watch(opts, { stdout, stderr, untilStopped });
    const run = { scan, view, changes, mark, render, diff }[opts.command];
    const result = await run(opts);
    stdout.write(result.output);
    const s = result.stats;
    if (s) {
      const changeCount = s.changes === undefined ? '' : `, ${s.changes} change(s)`;
      stderr.write(`cloud-mapper: ${s.nodes} nodes (${s.shown} shown), ${s.edges} edges, ${s.suggestions} unmatched${changeCount}, ${s.dictionary} dictionary values\n`);
    }
    for (const w of result.warnings ?? []) stderr.write(`warning: ${w}\n`);
    return 0;
  } catch (e) {
    // Messages here are written to carry no values (see guard.js and resource-graph.js).
    stderr.write(`cloud-mapper: ${e.message}\n`);
    return e.code === 'leak-detected' ? 3 : 1;
  }
}

async function scan(opts) {
  const env = readJson(opts.env);
  const offline = FIXTURE_FLAGS.some((f) => opts[f]);
  const warnings = [];
  let azureRows = [];
  let k8sItems = [];
  let azureChanges = [];
  if (offline) {
    if (opts.fixture) azureRows = readJson(opts.fixture);
    if (opts['k8s-fixture']) k8sItems = listItems(readJson(opts['k8s-fixture']));
    if (opts['changes-fixture']) azureChanges = readJson(opts['changes-fixture']);
  } else {
    const token = env.azure ? await getArmToken({ warn: (w) => warnings.push(w) }) : undefined;
    if (env.azure) azureRows = await collectResourceGraph(env.azure.scopes ?? [], { token });
    if (env.azure && opts.since) azureChanges = await collectResourceChanges(env.azure.scopes ?? [], opts.since, { token });
    if (env.kubernetes) {
      const k8s = await collectKubernetes(kubernetesConfig(env, opts.env));
      k8sItems = k8s.items;
      for (const r of k8s.skipped) {
        warnings.push(k8s.forbidden?.includes(r)
          ? `could not read ${r}: forbidden, the Kubernetes account may not list it (add get and list to its role)`
          : `could not read ${r} (not installed on the cluster, or kubectl failed for another reason)`);
      }
    }
  }
  const now = opts.now ? Date.parse(opts.now) : Date.now();
  const built = buildGraph(env, { azureRows, k8sItems, azureChanges, since: opts.since, now });
  const { tokenize } = opts;
  const runKey = tokenize === 'self' && opts.out ? randomBytes(32) : undefined;
  const runId = process.env.CANVAS_RUN_ID || randomUUID();
  const result = renderView(built.graph, built.meta, { view: opts.view, tokenize, runKey, runId });

  if (opts.out) {
    mkdirSync(opts.out, { recursive: true });
    writeJson(join(opts.out, 'graph.local.json'), { meta: built.meta, ...built.graph.toJSON() });
    writeJson(join(opts.out, 'dictionary.json'), result.dictionary);
    if (result.mapping) writeJson(join(opts.out, 'mapping.json'), result.mapping, PRIVATE);
    if (runKey) writeJson(join(opts.out, 'token.json'), tokenFileToJson({ key: runKey, runId }), PRIVATE);
  }
  return { output: result.view, stats: result.stats, warnings: [...built.warnings, ...warnings] };
}

/** The env file's kubernetes block, its kubeconfig resolved against the env file's folder. */
export function kubernetesConfig(env, envFile) {
  const k = env.kubernetes;
  if (!k?.kubeconfig) return k;
  if (typeof k.kubeconfig !== 'string') throw new Error('kubernetes.kubeconfig in the env file must be a path');
  const kubeconfig = resolve(dirname(envFile), k.kubeconfig);
  if (!existsSync(kubeconfig)) throw new Error('the kubeconfig named by kubernetes.kubeconfig in the env file was not found');
  return { ...k, kubeconfig };
}

function view(opts) {
  const { graph, meta, tokens } = loadSaved(opts);
  const requests = opts.requests ? readText(opts.requests === '-' ? 0 : opts.requests) : '';
  const result = renderView(graph, meta, { view: opts.view, requests, tokenize: opts.tokenize, ...tokens });
  saveMapping(opts, tokens, result.mapping);
  return { output: result.view, stats: result.stats };
}

function changes(opts) {
  const { graph, meta, tokens } = loadSaved(opts);
  const result = renderChangesJson(graph, meta, { tokenize: opts.tokenize, ...tokens });
  saveMapping(opts, tokens, result.mapping);
  return { output: result.json, stats: result.stats };
}

/**
 * The graph a scan saved, and in self mode the scan's run key, run id and mapping, so tokens match
 * the ones already handed out and tokenized references can be read back.
 */
function loadSaved(opts) {
  const graphFile = join(opts.from, 'graph.local.json');
  const saved = readJson(graphFile);
  if (!saved.meta) throw new Error(`${graphFile} was not written by this version of scan`);
  const graph = Graph.fromJSON(saved);
  if (opts.tokenize !== 'self') return { graph, meta: saved.meta, tokens: {} };
  const keyFile = join(opts.from, 'token.json');
  let token;
  try {
    token = tokenFileFromJson(JSON.parse(readFileSync(keyFile, 'utf8')));
  } catch {
    throw new Error(`self mode needs ${keyFile} from a self-mode scan; for a relay-mode scan pass --tokenize relay`);
  }
  const restore = readJson(join(opts.from, 'mapping.json'));
  return { graph, meta: saved.meta, tokens: { runKey: token.key, runId: token.runId, restore } };
}

/** Records the MARK lines in --requests; prints counts only, never what the lines say. */
function mark(opts) {
  const { graph, tokens } = loadSaved(opts);
  const text = readText(opts.requests === '-' ? 0 : opts.requests);
  const { marks, malformed } = parseMarkLines(text);
  const restore = opts.tokenize === 'self' ? (t) => t.replace(PLACEHOLDER_RE, (m) => tokens.restore[m] ?? m) : undefined;
  const at = opts.now ? new Date(opts.now).toISOString() : new Date().toISOString();
  const { resolved, unmatched } = resolveMarks(graph, marks, { restore, at, step: opts.step });
  if (resolved.length) appendFileSync(join(opts.from, 'marks.jsonl'), resolved.map((m) => `${JSON.stringify(m)}\n`).join(''), PRIVATE);
  return { output: `MARK: ${resolved.length} recorded, ${unmatched} matched nothing, ${malformed} malformed\n` };
}

/** The map with every recorded mark, as the viewer page, render JSON or Mermaid. */
function render(opts) {
  const { graph, meta, tokens } = loadSaved(opts);
  const against = loadEarlier(opts);
  const { output, dictionary } = renderMap(graph, meta, { format: opts.format ?? 'html', marks: loadMarks(opts.from), against, tokenize: opts.tokenize, ...tokens });
  if (against) saveDictionary(opts, dictionary);
  return { output };
}

/**
 * Compared with an earlier scan, output can name what only that scan had (a removed resource). The
 * redact step reads <from>/dictionary.json, so those values are added to it: it only grows, so a
 * redact step hides more, never less.
 */
function saveDictionary(opts, dictionary) {
  writeJson(join(opts.from, 'dictionary.json'), dictionaryToJson(dictionary));
}

/** Two snapshots compared, tokenized with the newer (--from) scan's run key. */
function diff(opts) {
  const { graph, meta, tokens } = loadSaved(opts);
  const result = renderDiff(loadEarlier(opts), { graph, meta }, { format: opts.format ?? 'text', tokenize: opts.tokenize, ...tokens });
  saveMapping(opts, tokens, result.mapping);
  saveDictionary(opts, result.dictionary);
  return { output: result.output };
}

/** The --against snapshot: its graph and meta only, since tokens come from --from's run key. */
function loadEarlier(opts) {
  if (!opts.against) return undefined;
  const file = join(opts.against, 'graph.local.json');
  const saved = readJson(file);
  if (!saved.meta) throw new Error(`${file} was not written by this version of scan`);
  return { graph: Graph.fromJSON(saved), meta: saved.meta };
}

/** Serves the viewer until stopped; the URL (with its access token) goes to stdout. */
async function watch(opts, { stdout, stderr, untilStopped }) {
  const { tokens } = loadSaved(opts);
  const build = () => {
    const { graph, meta } = loadSaved(opts);
    return renderMap(graph, meta, { format: 'json', marks: loadMarks(opts.from), against: loadEarlier(opts), tokenize: opts.tokenize, ...tokens }).output;
  };
  build(); // fail now, with exit 1 or 3, rather than on the first request
  const server = await startWatch({ files: [join(opts.from, 'graph.local.json'), join(opts.from, 'marks.jsonl')], build, port: Number(opts.port ?? 0) });
  stdout.write(`${server.url}\n`);
  stderr.write(`cloud-mapper: serving the map on 127.0.0.1:${server.port} (${opts.tokenize === 'self' ? 'tokens' : 'real values, this machine only'}); stop with Ctrl+C\n`);
  await untilStopped(server);
  await server.close();
  return 0;
}

function loadMarks(dir) {
  const file = join(dir, 'marks.jsonl');
  return existsSync(file) ? readMarks(readFileSync(file, 'utf8')) : [];
}

function waitForSignal() {
  return new Promise((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
}

/** Self mode: tokens new to this output are added to the saved mapping. */
function saveMapping(opts, tokens, mapping) {
  if (opts.tokenize !== 'self' || !mapping) return;
  writeJson(join(opts.from, 'mapping.json'), { ...tokens.restore, ...mapping }, PRIVATE);
}

function readText(source) {
  try {
    return readFileSync(source, 'utf8');
  } catch {
    throw new Error(`could not read ${source === 0 ? 'stdin' : source}`);
  }
}

// Written beside the target, then renamed over it: a redact node reading dictionary.json while diff
// adds to it sees the old file or the new one, never half of one.
function writeJson(file, value, options) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, options);
  try {
    renameSync(temporary, file);
  } catch (e) {
    rmSync(temporary, { force: true });
    throw e;
  }
}
