import { isIP } from 'node:net';
import { defineTool, durationFlag, readJson, readText, UsageError, EXIT } from '@ops-tools/core/cli';
import { probeAll } from './probe.js';

const USAGE = `usage: net-probe [options] <target>...
  targets: https://host[:port][/path]  http://...  tls://host:port  tcp://host:port  dns://host
  --targets <file>        JSON array of target strings, added to the ones on the command line
  --resolve <host[:port]=ip>  connect to ip instead of resolving host (repeatable), like curl --resolve
  --dns-server <ip>       ask this DNS server instead of the system resolver
  --sni <name>            TLS server name to send (default: the target's host)
  --ca <file>             extra trusted CA certificates (PEM), e.g. a private PKI root
  --method HEAD|GET       HTTP method (default HEAD; no body is read either way)
  --expect-status <codes> comma-separated HTTP statuses that count as ok (default: below 400)
  --timeout <duration>    per step, e.g. 5s (default 5s)
  --pretty                indent the JSON
Exit codes: 0 every target ok, 4 at least one failed, 2 usage, 1 other.`;

export const main = defineTool({
  name: 'net-probe',
  usage: USAGE,
  positionals: true,
  options: {
    targets: { type: 'string' },
    resolve: { type: 'string', multiple: true },
    'dns-server': { type: 'string' },
    sni: { type: 'string' },
    ca: { type: 'string', multiple: true },
    method: { type: 'string' },
    'expect-status': { type: 'string' },
    timeout: { type: 'string' },
  },
  async run(values, positionals) {
    const targets = [...positionals];
    if (values.targets) {
      const list = readJson(values.targets);
      if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) throw new UsageError('--targets must hold a JSON array of strings');
      targets.push(...list);
    }
    if (!targets.length) throw new UsageError('no targets');

    const resolve = new Map();
    for (const r of values.resolve ?? []) {
      const m = /^(.+)=(.+)$/.exec(r);
      if (!m || !isIP(m[2])) throw new UsageError('--resolve must look like host=ip or host:port=ip');
      resolve.set(m[1], m[2]);
    }
    if (values['dns-server'] && !isIP(values['dns-server'])) throw new UsageError('--dns-server must be an IP address');
    const method = (values.method ?? 'HEAD').toUpperCase();
    if (!['HEAD', 'GET'].includes(method)) throw new UsageError('--method must be HEAD or GET');
    let expectStatus;
    if (values['expect-status']) {
      expectStatus = values['expect-status'].split(',').map(Number);
      if (!expectStatus.every((n) => Number.isInteger(n) && n >= 100 && n <= 599)) throw new UsageError('--expect-status must be HTTP status codes');
    }

    const results = await probeAll(targets, {
      timeoutMs: durationFlag(values, 'timeout', 5000),
      method,
      expectStatus,
      resolve,
      dnsServer: values['dns-server'],
      sni: values.sni,
      ca: values.ca?.map((f) => readText(f)),
    });
    const failed = results.filter((r) => !r.ok).length;
    return {
      output: { summary: { total: results.length, ok: results.length - failed, failed }, targets: results },
      exit: failed ? EXIT.FAILED : EXIT.OK,
    };
  },
});
