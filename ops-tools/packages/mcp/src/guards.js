// What an agent is allowed to reach through the server, fixed by whoever starts it. The agent
// chooses arguments; it never widens these.

import { realpathSync, statSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { isIP } from 'node:net';
import { ToolError } from '@ops-tools/core/cli';

/**
 * Files the agent may read: paths relative to one root, resolved through symbolic links, which
 * must end up inside the root.
 */
export function fileGuard(root, { maxBytes = 50 * 1024 * 1024 } = {}) {
  const rootReal = realpathSync(root);
  return function resolveFile(path) {
    if (typeof path !== 'string' || !path) throw new ToolError('path is required');
    if (isAbsolute(path)) throw new ToolError('path must be relative to the server root');
    let real;
    try {
      real = realpathSync(resolve(rootReal, path));
    } catch {
      throw new ToolError('no such file under the server root');
    }
    const rel = relative(rootReal, real);
    if (rel.startsWith('..') || isAbsolute(rel) || rel === '') throw new ToolError('path is outside the server root');
    const st = statSync(real);
    if (!st.isFile()) throw new ToolError('path is not a file');
    if (st.size > maxBytes) throw new ToolError(`file is larger than ${maxBytes} bytes`);
    return { real, display: rel.split(sep).join('/') };
  };
}

function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
}

/** One allow pattern: host.example, *.example (subdomains only), an IPv4 address or IPv4 CIDR. */
export function parsePattern(raw) {
  const p = raw.trim().toLowerCase();
  const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(p);
  if (cidr && isIP(cidr[1]) === 4 && Number(cidr[2]) <= 32) {
    const bits = Number(cidr[2]);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return { kind: 'cidr', base: ipv4ToInt(cidr[1]) & mask, mask };
  }
  if (isIP(p)) return { kind: 'ip', value: p };
  if (/^\*\.[a-z0-9.-]+$/.test(p)) return { kind: 'suffix', value: p.slice(1) };
  if (/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(p)) return { kind: 'host', value: p };
  throw new Error(`not a host pattern: ${raw}`);
}

/** Hosts net-probe may contact. Names are matched as given; DNS answers are not re-checked. */
export function hostGuard(patterns) {
  const parsed = patterns.map(parsePattern);
  return function allowed(host) {
    const h = String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const family = isIP(h);
    return parsed.some((p) => {
      if (p.kind === 'host') return h === p.value;
      if (p.kind === 'suffix') return h.endsWith(p.value) && h.length > p.value.length;
      if (p.kind === 'ip') return h === p.value;
      return family === 4 && ((ipv4ToInt(h) & p.mask) >>> 0) === p.base;
    });
  };
}
