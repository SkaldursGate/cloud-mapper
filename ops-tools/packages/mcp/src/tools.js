// The tools the server can expose. Each one calls a tool's library directly (no child process)
// and returns the compact form an agent should read: text or YAML where the CLI offers it.
//
// `values` follows the manifests: "real" output can carry names, addresses and log text and goes
// to the model unredacted (the relay does not redact MCP results), so the server exposes such
// tools only when started with --allow-real-values. "none" output carries no input values.

import { readFileSync } from 'node:fs';
import { ToolError, parseJson, durationFlag } from '@ops-tools/core/cli';
import { getAzureToken, RESOURCES } from '@ops-tools/core/azure';
import { toYaml } from '@ops-tools/core/yaml';
import { probeAll, parseTarget } from '@ops-tools/net-probe';
import { groupLogs, toText as groupText } from '@ops-tools/log-slice/group';
import { buildQuery, runQuery, tableRows, patternsFrom } from '@ops-tools/log-slice/query';
import { slim } from '@ops-tools/kube-slim';
import { shape, toText as shapeText } from '@ops-tools/json-shape';
import { checkSchema, checkGolden, extractJson } from '@ops-tools/json-assert';
import { verifyPack } from '@ops-tools/evidence-pack';

const readJsonFile = (ctx, path) => parseJson(readFileSync(ctx.resolveFile(path).real, 'utf8'), path);
const readTextFile = (ctx, path) => readFileSync(ctx.resolveFile(path).real, 'utf8');
const json = (v) => JSON.stringify(v);

const pathProp = { type: 'string', description: 'File path relative to the server root' };

/** @type {Record<string, { description: string, values: 'real'|'none', needs: string[], openWorld?: boolean, inputSchema: object, run: (args: any, ctx: any) => Promise<string>|string }>} */
export const TOOLS = {
  net_probe: {
    description: 'Check reachability of up to 20 targets: DNS, then TCP, then TLS (chain, trust, name match, days left), then one HTTP HEAD/GET. Stops each target at the first failing step and says which. Targets: https://host[:port][/path], http://..., tls://host:port, tcp://host:port, dns://host. Only hosts the server allows can be probed.',
    values: 'real',
    needs: ['hosts'],
    openWorld: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['targets'],
      properties: {
        targets: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } },
        method: { enum: ['HEAD', 'GET'] },
        expectStatus: { type: 'array', items: { type: 'integer', minimum: 100, maximum: 599 }, description: 'HTTP statuses that count as ok (default: below 400)' },
        sni: { type: 'string', description: 'TLS server name to send instead of the host' },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 30 },
      },
    },
    async run(args, ctx) {
      const refused = [];
      args.targets.forEach((t, i) => {
        const parsed = parseTarget(t);
        if (!parsed.error && !ctx.hostAllowed(parsed.host)) refused.push(i + 1);
      });
      if (refused.length) throw new ToolError(`target${refused.length > 1 ? 's' : ''} ${refused.join(', ')} not in the hosts this server may probe`);
      const results = await probeAll(args.targets, {
        timeoutMs: (args.timeoutSeconds ?? 5) * 1000,
        method: args.method ?? 'HEAD',
        expectStatus: args.expectStatus,
        sni: args.sni,
        dnsServer: ctx.dnsServer,
        ca: ctx.ca,
      });
      const failed = results.filter((r) => !r.ok).length;
      return json({ summary: { total: results.length, ok: results.length - failed, failed }, targets: results });
    },
  },

  log_group: {
    description: 'Group a log file into templates with counts (variable parts masked, similar lines merged, stack traces folded to own-code frames, errors first). Optionally mark groups that are new compared with an earlier log_group JSON result saved as a file.',
    values: 'real',
    needs: ['root'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: pathProp,
        examples: { type: 'integer', minimum: 0, maximum: 20 },
        top: { type: 'integer', minimum: 1, maximum: 1000 },
        similarity: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
        frames: { type: 'integer', minimum: 0, maximum: 100 },
        baselinePath: { ...pathProp, description: 'An earlier log-slice group JSON output, relative to the server root' },
        format: { enum: ['text', 'json'], description: 'text (default) costs fewer tokens' },
      },
    },
    run(args, ctx) {
      let baseline;
      if (args.baselinePath) {
        const prev = readJsonFile(ctx, args.baselinePath);
        if (!Array.isArray(prev?.groups)) throw new ToolError('baselinePath is not a log-slice group JSON output');
        baseline = prev.groups.map((g) => g.template);
      }
      const result = groupLogs(readTextFile(ctx, args.path), { examples: args.examples, top: args.top, similarity: args.similarity, frames: args.frames, baseline });
      return args.format === 'json' ? json(result) : groupText(result);
    },
  },

  log_query: {
    description: 'Run KQL against the Log Analytics workspace this server is set up for, with reduce appended, so only the top patterns and their counts come back. Give the rows to group, e.g. ContainerLogV2 | where PodNamespace == "web".',
    values: 'real',
    needs: ['workspace'],
    openWorld: true,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 4000 },
        column: { type: 'string', description: 'Text column (default Message; ContainerLogV2 uses LogMessage)' },
        since: { type: 'string', pattern: '^\\d+(ms|s|m|h|d)$', description: 'Time window, e.g. 6h (default 1h)' },
        threshold: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
        top: { type: 'integer', minimum: 1, maximum: 500 },
      },
    },
    async run(args, ctx) {
      const query = buildQuery({ base: args.query, column: args.column ?? 'Message', threshold: args.threshold ?? 0.1, top: args.top ?? 50 });
      const body = ctx.logFixture
        ? parseJson(readFileSync(ctx.logFixture, 'utf8'), 'log fixture')
        : await runQuery({ workspace: ctx.workspace, query, timespanMs: durationFlag({ since: args.since }, 'since', 3600e3), token: await getAzureToken(RESOURCES.logAnalytics) });
      return groupText(patternsFrom(tableRows(body)));
    },
  },

  kube_slim: {
    description: 'Read a file of kubectl JSON output (one object, a List or an array) and return it without bookkeeping, API defaults, the service-account volume and healthy conditions, as YAML. Events are grouped by object and reason; Secret values become their length.',
    values: 'real',
    needs: ['root'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: pathProp,
        rawStatus: { type: 'boolean', description: 'Keep status unchanged' },
        format: { enum: ['yaml', 'json'] },
      },
    },
    run(args, ctx) {
      const result = slim(readJsonFile(ctx, args.path), { rawStatus: args.rawStatus });
      return args.format === 'json' ? json(result) : toYaml(result);
    },
  },

  json_shape: {
    description: 'Describe a large JSON file instead of reading it: every path with its types, presence, value range or few distinct values, plus two sample records from the largest array. Use it before deciding which part of a big file to look at.',
    values: 'real',
    needs: ['root'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: pathProp,
        maxDistinct: { type: 'integer', minimum: 0, maximum: 100 },
        samples: { type: 'integer', minimum: 0, maximum: 20 },
        format: { enum: ['text', 'json'], description: 'text (default) costs fewer tokens' },
      },
    },
    run(args, ctx) {
      const result = shape(readJsonFile(ctx, args.path), { maxDistinct: args.maxDistinct, samples: args.samples });
      return args.format === 'json' ? json(result) : shapeText(result);
    },
  },

  json_assert: {
    description: 'Check a JSON file (or the JSON inside a text file, with extract) against a JSON Schema and/or a golden file. Results list paths and rules only, never the document\'s values.',
    values: 'none',
    needs: ['root'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: pathProp,
        schema: { type: 'object', description: 'An inline JSON Schema' },
        schemaPath: { ...pathProp, description: 'A JSON Schema file, relative to the server root' },
        goldenPath: { ...pathProp, description: 'Expected document, relative to the server root' },
        ignore: { type: 'array', items: { type: 'string' }, description: 'JSON Pointers skipped in the golden comparison; * matches one segment' },
        extract: { type: 'boolean', description: 'Find the JSON inside prose or a fenced block' },
      },
    },
    run(args, ctx) {
      if (!args.schema && !args.schemaPath && !args.goldenPath) throw new ToolError('give schema, schemaPath or goldenPath');
      if (args.schema && args.schemaPath) throw new ToolError('give schema or schemaPath, not both');
      const text = readTextFile(ctx, args.path);
      let doc;
      if (args.extract) doc = extractJson(text);
      else { try { doc = JSON.parse(text); } catch { doc = undefined; } }
      if (doc === undefined) return json({ ok: false, checked: [], errors: [{ path: '', rule: 'json', message: args.extract ? 'no JSON found' : 'not valid JSON (try extract)' }] });
      const checked = [];
      const errors = [];
      const schema = args.schema ?? (args.schemaPath ? readJsonFile(ctx, args.schemaPath) : undefined);
      if (schema) { checked.push('schema'); for (const e of checkSchema(doc, schema)) errors.push({ check: 'schema', ...e }); }
      if (args.goldenPath) { checked.push('golden'); for (const e of checkGolden(doc, readJsonFile(ctx, args.goldenPath), { ignore: args.ignore ?? [] })) errors.push({ check: 'golden', ...e }); }
      return json({ ok: errors.length === 0, checked, errors });
    },
  },

  evidence_verify: {
    description: 'Verify an evidence-pack archive: every file against its manifest hash, nothing missing, nothing extra.',
    values: 'none',
    needs: ['root'],
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: { path: pathProp },
    },
    run(args, ctx) {
      return json(verifyPack(readFileSync(ctx.resolveFile(args.path).real)));
    },
  },
};
