// Reads from Azure Resource Graph, read-only: every resource in the configured scopes, and the
// property-level changes Resource Graph keeps for 14 days (table `resourcechanges`).

const ENDPOINT = 'https://management.azure.com/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01';
const PAGE = 1000;

// `identity` names the managed identities a resource runs as; like every column, only the paths a
// type spec lists are kept.
const COLUMNS = 'id, name, type, kind, location, resourceGroup, subscriptionId, sku, identity, properties';

const quoteList = (values) => values.map((v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`).join(', ');

/** KQL for one scope. Resource group names are quoted as string literals, never spliced raw. */
export function scopeQuery(resourceGroups) {
  const base = `resources | project ${COLUMNS}`;
  if (!resourceGroups?.length) return base;
  return `resources | where resourceGroup in~ (${quoteList(resourceGroups)}) | project ${COLUMNS}`;
}

/**
 * KQL for the changes in one scope since a KQL timespan (`6h`, `30m`, `2d`; validated by the
 * caller, see src/util/since.js). The resource group is read from the target's ARM id.
 */
export function changesQuery(resourceGroups, since) {
  if (!/^\d+[mhd]$/.test(since)) throw new Error('a change window must look like 30m, 6h or 2d');
  const rg = resourceGroups?.length
    ? ` | where tostring(split(tolower(targetResourceId), '/')[4]) in~ (${quoteList(resourceGroups)})`
    : '';
  return [
    'resourcechanges',
    'extend at = todatetime(properties.changeAttributes.timestamp), targetResourceId = tostring(properties.targetResourceId)',
    `where at > ago(${since})${rg}`,
    'project id, at, targetResourceId, changeType = tostring(properties.changeType),'
      + ' changedBy = tostring(properties.changeAttributes.changedBy), clientType = tostring(properties.changeAttributes.clientType),'
      + ' changes = properties.changes',
    'order by at desc',
  ].join(' | ');
}

/**
 * @param {{ subscription: string, resourceGroups?: string[] }[]} scopes
 * @param {{ token: string, fetchImpl?: typeof fetch }} deps
 * @returns {Promise<object[]>} rows, de-duplicated by id across scopes
 */
export function collectResourceGraph(scopes, deps) {
  return queryScopes(scopes, (scope) => scopeQuery(scope.resourceGroups), deps);
}

/**
 * @param {{ subscription: string, resourceGroups?: string[] }[]} scopes
 * @param {string} since KQL timespan
 * @param {{ token: string, fetchImpl?: typeof fetch }} deps
 * @returns {Promise<object[]>} change rows: id, at, targetResourceId, changeType, changedBy, clientType, changes
 */
export function collectResourceChanges(scopes, since, deps) {
  return queryScopes(scopes, (scope) => changesQuery(scope.resourceGroups, since), deps);
}

async function queryScopes(scopes, queryFor, { token, fetchImpl = fetch }) {
  const rows = new Map();
  for (const scope of scopes) {
    let skipToken;
    do {
      const res = await fetchImpl(ENDPOINT, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          subscriptions: [scope.subscription],
          query: queryFor(scope),
          options: { $top: PAGE, resultFormat: 'objectArray', ...(skipToken ? { $skipToken: skipToken } : {}) },
        }),
      });
      if (!res.ok) {
        // The body can echo the query or the scope; report the status only.
        throw new Error(`Resource Graph query failed with HTTP ${res.status}`);
      }
      const body = await res.json();
      for (const row of body.data ?? []) rows.set(String(row.id).toLowerCase(), row);
      skipToken = body.$skipToken;
    } while (skipToken);
  }
  return [...rows.values()];
}
