// IPv4 helpers for classification (private or public) and subnet containment.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** @param {string} value */
export function isIpv4(value) {
  const m = IPV4.exec(value);
  return Boolean(m) && m.slice(1).every((o) => Number(o) <= 255);
}

/** @param {string} ip */
function toInt(ip) {
  return ip.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
}

/** RFC 1918, CGNAT (100.64/10) and link-local count as private. */
export function isPrivateIpv4(ip) {
  if (!isIpv4(ip)) return false;
  return ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16']
    .some((cidr) => cidrContains(cidr, ip));
}

/**
 * @param {string} cidr e.g. 10.20.4.0/24
 * @param {string} ip
 */
export function cidrContains(cidr, ip) {
  const [base, bitsText] = cidr.split('/');
  const bits = Number(bitsText);
  if (!isIpv4(base) || !isIpv4(ip) || !(bits >= 0 && bits <= 32)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((toInt(base) & mask) >>> 0) === ((toInt(ip) & mask) >>> 0);
}
