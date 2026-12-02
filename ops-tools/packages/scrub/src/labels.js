// Token labels. A label says what kind of value hides behind a token without revealing it:
// it is built only from the field class and the node's kind, never from a name or a value.

import { isIpv4, isPrivateIpv4 } from './ip.js';

/**
 * @param {string} cls field class
 * @param {string} kind kind of the node the value belongs to
 * @param {string} value the real value, used only to tell an IP, a CIDR or a host apart
 * @returns {string} e.g. NAME_GATEWAY, PIP_PUBLIC_IP, IP_LOAD_BALANCER, HOST_SECRET_STORE
 */
export function labelFor(cls, kind, value) {
  const k = kind.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  switch (cls) {
    case 'internal-name': return `NAME_${k}`;
    case 'identifier': return `ID_${k}`;
    case 'secret': return `SECRET_${k}`;
    case 'private-address': return value.includes('/') ? `CIDR_${k}` : `IP_${k}`;
    case 'public-endpoint':
      if (isIpv4(value)) return isPrivateIpv4(value) ? `IP_${k}` : `PIP_${k}`;
      return value.includes('/') && !value.includes('://') ? `CIDR_${k}` : `HOST_${k}`;
    default: return `VALUE_${k}`;
  }
}

/** Classifies an address found in a field declared only as `ip`. */
export function ipClass(value) {
  return isPrivateIpv4(value) ? 'private-address' : 'public-endpoint';
}
