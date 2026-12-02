// Reads values from plain objects by a dotted path where `[]` flattens an array:
// `properties.pools[].addresses[].ip` returns every ip in every pool, and `{}` takes an object's
// keys: `identity.userAssignedIdentities{}` returns the identities' ARM ids. An array of segments
// reads keys that contain dots, such as Kubernetes annotations.

/**
 * @param {unknown} obj
 * @param {string | string[]} path
 * @returns {unknown[]} every non-empty value found, in document order
 */
export function readPath(obj, path) {
  let current = [obj];
  for (const raw of Array.isArray(path) ? path : path.split('.')) {
    const flatten = raw.endsWith('[]');
    const keys = raw.endsWith('{}');
    const key = flatten || keys ? raw.slice(0, -2) : raw;
    const next = [];
    for (const item of current) {
      if (item === null || typeof item !== 'object') continue;
      const value = item[key];
      if (value === undefined || value === null) continue;
      if (flatten) {
        if (Array.isArray(value)) next.push(...value);
      } else if (keys) {
        if (typeof value === 'object' && !Array.isArray(value)) next.push(...Object.keys(value));
      } else {
        next.push(value);
      }
    }
    current = next;
  }
  return current.filter((v) => v !== undefined && v !== null && v !== '');
}
