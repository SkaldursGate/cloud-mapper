// Reachability checks for one target, in the order traffic takes: DNS, TCP, TLS, HTTP. Each step
// runs only if the one before it worked, so the first failing step is the answer. Nothing is
// changed anywhere: TCP opens and closes a connection, HTTP sends one HEAD (or GET) and reads no body.

import { lookup as dnsLookup, Resolver } from 'node:dns/promises';
import { connect as tcpConnect, isIP } from 'node:net';
import { connect as tlsConnect, checkServerIdentity, rootCertificates } from 'node:tls';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { performance } from 'node:perf_hooks';
import { ipScope } from './ip.js';

const DEFAULT_PORT = { https: 443, http: 80, tls: 443 };
const STEPS = { https: ['dns', 'tcp', 'tls', 'http'], http: ['dns', 'tcp', 'http'], tls: ['dns', 'tcp', 'tls'], tcp: ['dns', 'tcp'], dns: ['dns'] };
const HEADERS_KEPT = ['server', 'location', 'content-type', 'content-length', 'via'];

/** Parse `https://host[:port][/path]`, `tls://host:port`, `tcp://host:port` or `dns://host`. */
export function parseTarget(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: 'not a URL (use https://, http://, tls://, tcp:// or dns://)' };
  }
  const scheme = url.protocol.replace(/:$/, '');
  if (!STEPS[scheme]) return { error: `unsupported scheme ${scheme}` };
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) return { error: 'no host' };
  const port = url.port ? Number(url.port) : DEFAULT_PORT[scheme];
  if (scheme === 'tcp' && !port) return { error: 'tcp:// needs a port' };
  return { scheme, host, port, path: `${url.pathname || '/'}${url.search}`, steps: STEPS[scheme] };
}

const ms = (start) => Math.round(performance.now() - start);
const code = (e) => e?.code ?? e?.name ?? 'ERROR';

function withTimeout(promise, timeoutMs, onTimeout) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        reject(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function checkDns(t, opts) {
  const start = performance.now();
  const override = opts.resolve?.get(`${t.host}:${t.port}`) ?? opts.resolve?.get(t.host);
  if (override) return { ok: true, via: 'override', addresses: [{ address: override, family: isIP(override), scope: ipScope(override) }] };
  if (isIP(t.host)) return { ok: true, via: 'literal', addresses: [{ address: t.host, family: isIP(t.host), scope: ipScope(t.host) }] };
  try {
    let addresses;
    let cname;
    if (opts.dnsServer) {
      const r = new Resolver({ timeout: opts.timeoutMs, tries: 1 });
      r.setServers([opts.dnsServer]);
      const [v4, v6, cn] = await Promise.allSettled([r.resolve4(t.host), r.resolve6(t.host), r.resolveCname(t.host)]);
      addresses = [...(v4.value ?? []).map((a) => ({ address: a, family: 4 })), ...(v6.value ?? []).map((a) => ({ address: a, family: 6 }))];
      if (cn.status === 'fulfilled') cname = cn.value;
      if (!addresses.length) throw Object.assign(new Error('no records'), { code: v4.reason?.code ?? 'ENOTFOUND' });
    } else {
      addresses = await withTimeout(opts.lookup(t.host, { all: true }), opts.timeoutMs);
    }
    return {
      ok: true,
      ms: ms(start),
      via: opts.dnsServer ? 'server' : 'system',
      ...(cname ? { cname } : {}),
      addresses: addresses.map((a) => ({ address: a.address, family: a.family, scope: ipScope(a.address) })),
    };
  } catch (e) {
    return { ok: false, ms: ms(start), via: opts.dnsServer ? 'server' : 'system', error: code(e) };
  }
}

function checkTcp(t, address, opts) {
  const start = performance.now();
  return new Promise((resolve) => {
    const socket = tcpConnect({ host: address, port: t.port });
    const done = (result) => { socket.destroy(); resolve({ ...result, ms: ms(start), address }); };
    socket.setTimeout(opts.timeoutMs, () => done({ ok: false, error: 'ETIMEDOUT' }));
    socket.once('connect', () => done({ ok: true }));
    socket.once('error', (e) => done({ ok: false, error: code(e) }));
  });
}

function certSummary(cert) {
  const sans = (cert.subjectaltname ?? '').split(/,\s*/).filter(Boolean).map((s) => s.replace(/^(DNS|IP Address):/, ''));
  const validTo = new Date(cert.valid_to);
  return {
    subject: cert.subject?.CN ?? null,
    issuer: cert.issuer?.CN ?? null,
    ...(sans.length ? { sans } : {}),
    validFrom: new Date(cert.valid_from).toISOString(),
    validTo: validTo.toISOString(),
    daysLeft: Math.floor((validTo.getTime() - Date.now()) / 86400e3),
  };
}

function chainOf(peer) {
  const chain = [];
  const seen = new Set();
  for (let c = peer; c && Object.keys(c).length && !seen.has(c.fingerprint256); c = c.issuerCertificate) {
    seen.add(c.fingerprint256);
    chain.push(certSummary(c));
  }
  return chain;
}

function tlsOptions(t, address, opts) {
  const servername = opts.sni ?? (isIP(t.host) ? undefined : t.host);
  return {
    host: address,
    port: t.port,
    servername,
    // Verification is reported, not enforced, so a bad certificate is a finding and not a dead end.
    rejectUnauthorized: false,
    ...(opts.ca ? { ca: [...rootCertificates, ...opts.ca] } : {}),
  };
}

function checkTls(t, address, opts) {
  const start = performance.now();
  return new Promise((resolve) => {
    const socket = tlsConnect({ ...tlsOptions(t, address, opts), ALPNProtocols: ['h2', 'http/1.1'] });
    const done = (result) => { socket.destroy(); resolve({ ...result, ms: ms(start) }); };
    socket.setTimeout(opts.timeoutMs, () => done({ ok: false, error: 'ETIMEDOUT' }));
    socket.once('error', (e) => done({ ok: false, error: code(e) }));
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate(true);
      const nameToCheck = opts.sni ?? t.host;
      const identityError = peer && Object.keys(peer).length ? checkServerIdentity(nameToCheck, peer) : new Error('no certificate');
      const chain = peer && Object.keys(peer).length ? chainOf(peer) : [];
      const trusted = socket.authorized;
      const nameMatches = !identityError;
      const notExpired = chain.length > 0 && chain[0].daysLeft >= 0;
      done({
        ok: trusted && nameMatches && notExpired,
        trusted,
        ...(trusted ? {} : { trustError: String(socket.authorizationError ?? 'UNKNOWN') }),
        nameMatches,
        servername: tlsOptions(t, address, opts).servername ?? null,
        protocol: socket.getProtocol(),
        cipher: socket.getCipher()?.name ?? null,
        alpn: socket.alpnProtocol || null,
        chain,
      });
    });
  });
}

function checkHttp(t, address, opts) {
  const start = performance.now();
  const secure = t.scheme === 'https';
  const request = secure ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve({ ...result, ms: ms(start) }); } };
    const req = request({
      ...(secure ? tlsOptions(t, address, opts) : { host: address, port: t.port }),
      method: opts.method,
      path: t.path,
      headers: { host: t.port === (secure ? 443 : 80) ? t.host : `${t.host}:${t.port}`, 'user-agent': 'net-probe', accept: '*/*' },
      agent: false,
    }, (res) => {
      const headers = {};
      for (const h of HEADERS_KEPT) if (res.headers[h] !== undefined) headers[h] = res.headers[h];
      const expected = opts.expectStatus;
      const ok = expected ? expected.includes(res.statusCode) : res.statusCode < 400;
      res.destroy();
      finish({ ok, status: res.statusCode, httpVersion: res.httpVersion, headers });
    });
    req.setTimeout(opts.timeoutMs, () => { req.destroy(); finish({ ok: false, error: 'ETIMEDOUT' }); });
    req.once('error', (e) => finish({ ok: false, error: code(e) }));
    req.end();
  });
}

/**
 * Probe one target.
 * @param {string} raw
 * @param {{ timeoutMs: number, method?: string, expectStatus?: number[], resolve?: Map<string,string>,
 *   dnsServer?: string, sni?: string, ca?: string[], lookup?: typeof dnsLookup }} options
 */
export async function probe(raw, options) {
  const given = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
  const opts = { method: 'HEAD', lookup: dnsLookup, ...given };
  const t = parseTarget(raw);
  if (t.error) return { target: raw, ok: false, error: t.error, checks: {} };
  const checks = {};
  let failedAt = null;
  let address;
  for (const step of t.steps) {
    if (failedAt) {
      checks[step] = { skipped: `${failedAt} failed` };
      continue;
    }
    let result;
    if (step === 'dns') {
      result = await checkDns(t, opts);
      // Connect to the first IPv4 address when there is one: that is what most clients try first.
      address = result.addresses?.find((a) => a.family === 4)?.address ?? result.addresses?.[0]?.address;
    } else if (step === 'tcp') result = await checkTcp(t, address, opts);
    else if (step === 'tls') result = await checkTls(t, address, opts);
    else result = await checkHttp(t, address, opts);
    checks[step] = result;
    if (!result.ok) failedAt = step;
  }
  return { target: raw, ok: !failedAt, ...(failedAt ? { failedAt } : {}), host: t.host, port: t.port ?? null, checks };
}

/** Probe many targets, a few at a time, keeping input order. */
export async function probeAll(targets, options, concurrency = 8) {
  const results = new Array(targets.length);
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const i = next++;
      results[i] = await probe(targets[i], options);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return results;
}
