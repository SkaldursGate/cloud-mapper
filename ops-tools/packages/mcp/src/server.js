// ops-tools-mcp: one stdio MCP server for the read-only tools. Whoever starts it decides which
// tools exist and what they may reach; the agent only fills in arguments. stdout is the protocol
// channel, so everything else goes to stderr.

import { parseArgs } from 'node:util';
import { readFileSync, existsSync } from 'node:fs';
import { isIP } from 'node:net';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import Ajv2020 from 'ajv/dist/2020.js';
import { ToolError, UsageError } from '@ops-tools/core/cli';
import { scrubText, restoreText, LeakError, dictionaryFromJson, tokenFileFromJson } from '@ops-tools/scrub';
import { mergeMapping } from '@ops-tools/scrub/cli';
import { TOOLS } from './tools.js';
import { fileGuard, hostGuard, parsePattern } from './guards.js';

export const USAGE = `usage: ops-tools-mcp --tools <name,...> [options]
  --tools <list>          tools to expose: ${Object.keys(TOOLS).join(', ')}
  --root <dir>            the only directory file tools may read (needed by log_group, kube_slim,
                          json_shape, json_assert, evidence_verify)
  --allow-hosts <list>    hosts net_probe may contact: host.example, *.example, 10.0.0.0/8, 192.0.2.7
                          (needed by net_probe; repeatable or comma-separated)
  --workspace <id>        the Log Analytics workspace log_query runs against (needed by log_query)
  --dns-server <ip>       DNS server net_probe asks instead of the system resolver
  --ca <file>             extra trusted CA certificates (PEM) for net_probe (repeatable)
  --allow-real-values     allow tools whose output carries real names, addresses or log text
                          (net_probe, log_group, log_query, kube_slim, json_shape). The relay does
                          not redact MCP results, so these also need --dictionary and --token:
                          they never start untokenized.
  --dictionary <file>     tokenize real-value output with scrub: dictionary values, then values
  --token <file>          found by shape (emails, IPs, GUIDs, hosts, ...), become keyed tokens,
                          the same as a cloud-mapper scan with this dictionary.json and token.json.
                          Output with a value left over is withheld. Both or neither.
  --mapping <file>        token -> value pairs: read at start (a scan's mapping.json, so tokens from
                          the map work in arguments) and extended (mode 0600), for scrub restore
  --allow-patterns <file> one regex per line: detected values to leave readable (vendor hosts)
  --log-fixture <file>    log_query reads this saved response instead of calling Azure (offline)

With scrub, tokens the server knows are put back into arguments before a tool runs, so an agent can
pass a token from the map or an earlier result. Detection is by shape only (a bare name or a
free-form id is never found), so tokenizing does not lift the --allow-real-values requirement either.`;

const NEED_FLAG = { root: '--root', hosts: '--allow-hosts', workspace: '--workspace' };

/** Parse and check the server's own flags. Throws UsageError with a message for stderr. */
export function configure(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        tools: { type: 'string' },
        root: { type: 'string' },
        'allow-hosts': { type: 'string', multiple: true },
        workspace: { type: 'string' },
        'dns-server': { type: 'string' },
        ca: { type: 'string', multiple: true },
        'allow-real-values': { type: 'boolean' },
        'log-fixture': { type: 'string' },
        dictionary: { type: 'string' },
        token: { type: 'string' },
        mapping: { type: 'string' },
        'allow-patterns': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    throw new UsageError(e.message);
  }
  if (values.help) throw new UsageError('');
  const names = (values.tools ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!names.length) throw new UsageError('--tools is required (no tool is exposed by default)');
  const unknown = names.filter((n) => !TOOLS[n]);
  if (unknown.length) throw new UsageError(`unknown tools: ${unknown.join(', ')}`);
  const real = names.filter((n) => TOOLS[n].values === 'real');
  if (real.length && !values['allow-real-values']) {
    throw new UsageError(`${real.join(', ')} ${real.length > 1 ? 'return' : 'returns'} real values, which reach the model unredacted; pass --allow-real-values to expose ${real.length > 1 ? 'them' : 'it'}`);
  }
  // The relay does not redact MCP results, and agent nodes only name tools, so this server is the
  // one place that can insist on tokenizing: real-value tools never start untokenized.
  if (real.length && !(values.dictionary && values.token)) {
    throw new UsageError(`${real.join(', ')} ${real.length > 1 ? 'need' : 'needs'} --dictionary and --token, so ${real.length > 1 ? 'their' : 'its'} output is tokenized before the model sees it`);
  }
  const hosts = (values['allow-hosts'] ?? []).flatMap((h) => h.split(',')).map((h) => h.trim()).filter(Boolean);
  for (const h of hosts) {
    try { parsePattern(h); } catch (e) { throw new UsageError(e.message); }
  }
  const have = { root: Boolean(values.root), hosts: hosts.length > 0, workspace: Boolean(values.workspace || values['log-fixture']) };
  for (const n of names) {
    for (const need of TOOLS[n].needs) if (!have[need]) throw new UsageError(`${n} needs ${NEED_FLAG[need]}`);
  }
  if (values['dns-server'] && !isIP(values['dns-server'])) throw new UsageError('--dns-server must be an IP address');

  const ctx = {
    hostAllowed: hostGuard(hosts),
    dnsServer: values['dns-server'],
    workspace: values.workspace,
    logFixture: values['log-fixture'],
  };
  try {
    if (values.root) ctx.resolveFile = fileGuard(values.root);
    if (values.ca) ctx.ca = values.ca.map((f) => readFileSync(f, 'utf8'));
  } catch {
    throw new UsageError('--root must be an existing directory and every --ca a readable file');
  }
  if (Boolean(values.dictionary) !== Boolean(values.token)) throw new UsageError('--dictionary and --token go together');
  if ((values.mapping || values['allow-patterns']) && !values.token) throw new UsageError('--mapping and --allow-patterns need --dictionary and --token');
  if (values.dictionary) {
    try {
      const known = values.mapping && existsSync(values.mapping) ? JSON.parse(readFileSync(values.mapping, 'utf8')) : {};
      ctx.scrub = {
        dict: dictionaryFromJson(JSON.parse(readFileSync(values.dictionary, 'utf8'))),
        run: tokenFileFromJson(JSON.parse(readFileSync(values.token, 'utf8'))),
        detect: { allowPatterns: values['allow-patterns'] ? readFileSync(values['allow-patterns'], 'utf8') : undefined },
        mapping: new Map(Object.entries(known)),
        mappingFile: values.mapping,
      };
    } catch {
      throw new UsageError('--dictionary must be a dictionary.json, --token a token.json and --mapping a mapping.json (see the scrub README)');
    }
  }
  return { names, ctx };
}

/** Every string inside the arguments, with known tokens replaced by their values. */
export function restoreArgs(value, mapping) {
  if (typeof value === 'string') return restoreText(value, mapping);
  if (Array.isArray(value)) return value.map((v) => restoreArgs(v, mapping));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restoreArgs(v, mapping)]));
  return value;
}

/** Build the MCP server for the chosen tools. */
export function buildServer({ names, ctx }, { version = '0.1.0' } = {}) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const tools = names.map((name) => ({ name, def: TOOLS[name], validate: ajv.compile(TOOLS[name].inputSchema) }));
  const server = new Server({ name: 'ops-tools', version }, { capabilities: { tools: {} } });

  server.setRequestHandler('tools/list', async () => ({
    tools: tools.map(({ name, def }) => ({
      name,
      description: def.description,
      inputSchema: def.inputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: Boolean(def.openWorld) },
    })),
  }));

  server.setRequestHandler('tools/call', async (request) => {
    const { name } = request.params;
    // Tokens the server handed out (or a scan's mapping knows) become real values again here, so
    // guards such as the host allowlist judge the real value.
    const args = ctx.scrub ? restoreArgs(request.params.arguments ?? {}, ctx.scrub.mapping) : (request.params.arguments ?? {});
    const tool = tools.find((t) => t.name === name);
    const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
    if (!tool) return fail(`no tool named ${JSON.stringify(name)} on this server`);
    if (!tool.validate(args)) {
      return fail(`invalid arguments: ${tool.validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`);
    }
    try {
      let text = await tool.def.run(args, ctx);
      if (ctx.scrub && tool.def.values === 'real') {
        // Fail closed: scrubText throws LeakError when any dictionary value, or anything address-,
        // GUID- or email-shaped, is left after the dictionary and the detectors.
        const scrubbed = scrubText(text, ctx.scrub.dict, ctx.scrub.run, { detect: ctx.scrub.detect });
        for (const [t, v] of scrubbed.mapping) ctx.scrub.mapping.set(t, v);
        if (ctx.scrub.mappingFile) mergeMapping(ctx.scrub.mappingFile, scrubbed.mapping);
        text = scrubbed.text;
      }
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      // Our messages carry no values; anything else is reported by type only.
      if (e instanceof LeakError) return fail(`output withheld: ${e.message.replace(/^refusing to emit output: /, '')}`);
      if (e instanceof ToolError || e instanceof UsageError) return fail(e.message);
      return fail(`unexpected ${e?.name ?? 'error'}${e?.code ? ` (${e.code})` : ''}`);
    }
  });
  return server;
}

export async function main(argv = process.argv.slice(2)) {
  let config;
  try {
    config = configure(argv);
  } catch (e) {
    process.stderr.write(`${e.message ? `ops-tools-mcp: ${e.message}\n` : ''}${USAGE}\n`);
    process.exitCode = e.message ? 2 : 0;
    return;
  }
  const server = buildServer(config);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`ops-tools-mcp: serving ${config.names.join(', ')}\n`);
}
