// Which kind of network an address belongs to. "private" is what usually decides a DNS question
// in Azure: did the name resolve to the private endpoint or to the public one?

import { isIP } from 'node:net';

function v4Scope(a) {
  const [x, y] = a.split('.').map(Number);
  if (x === 127) return 'loopback';
  if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)) return 'private';
  if (x === 100 && y >= 64 && y <= 127) return 'shared';
  if (x === 169 && y === 254) return 'link-local';
  return 'public';
}

export function ipScope(address) {
  const family = isIP(address);
  if (family === 4) return v4Scope(address);
  if (family === 6) {
    const a = address.toLowerCase();
    if (a === '::1') return 'loopback';
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
    if (mapped) return v4Scope(mapped[1]);
    if (/^f[cd]/.test(a)) return 'private';
    if (/^fe[89ab]/.test(a)) return 'link-local';
    return 'public';
  }
  return 'unknown';
}
