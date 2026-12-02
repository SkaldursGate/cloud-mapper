// Has Log Analytics do the grouping: the caller's query picks the rows, KQL's `reduce` turns them
// into patterns with counts, and only the top patterns come back. Read-only: the query API
// cannot change anything.

import { ToolError } from '@ops-tools/core/cli';

const ENDPOINT = 'https://api.loganalytics.io/v1/workspaces';
const COLUMN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/** ISO 8601 duration for the API's timespan parameter. */
export function isoDuration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  return minutes % 1440 === 0 ? `P${minutes / 1440}D` : `PT${minutes}M`;
}

/**
 * The full KQL: the caller's query, the text column turned into a string (ContainerLogV2's
 * LogMessage is dynamic), then reduce and top.
 */
export function buildQuery({ base, column, threshold, top }) {
  if (!COLUMN.test(column)) throw new ToolError('--column must be a column name');
  if (!(threshold > 0 && threshold < 1)) throw new ToolError('--threshold must be between 0 and 1');
  return [
    base.trim().replace(/;\s*$/, ''),
    `| extend LogSliceText = tostring(${column})`,
    `| where isnotempty(LogSliceText)`,
    `| reduce by LogSliceText with threshold=${threshold}`,
    `| top ${top} by Count desc`,
  ].join('\n');
}

/** Turn a query API response into row objects. */
export function tableRows(body) {
  const table = body?.tables?.[0];
  if (!table) return [];
  const names = table.columns.map((c) => c.name);
  return table.rows.map((row) => Object.fromEntries(row.map((v, i) => [names[i], v])));
}

/**
 * @param {{ workspace: string, query: string, timespanMs: number, token: string, fetchImpl?: typeof fetch }} p
 */
export async function runQuery({ workspace, query, timespanMs, token, fetchImpl = fetch }) {
  const res = await fetchImpl(`${ENDPOINT}/${encodeURIComponent(workspace)}/query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, timespan: isoDuration(timespanMs) }),
  });
  if (!res.ok) {
    // The error body can quote the query; report the status and the API's error codes only.
    let codes = '';
    try {
      const b = await res.json();
      codes = [b?.error?.code, b?.error?.innererror?.code].filter(Boolean).join('/');
    } catch { /* no JSON body */ }
    throw new ToolError(`Log Analytics query failed with HTTP ${res.status}${codes ? ` (${codes})` : ''}`);
  }
  return res.json();
}

/** Shape reduce's rows (Pattern, Count, Representative) like the local grouping's output. */
export function patternsFrom(rows, { maxExampleChars = 400 } = {}) {
  const groups = rows.map((r) => {
    const rep = String(r.Representative ?? '');
    return {
      template: String(r.Pattern ?? '').replace(/\s+/g, ' ').trim(),
      count: Number(r.Count ?? 0),
      examples: rep ? [{ line: rep.length > maxExampleChars ? `${rep.slice(0, maxExampleChars)}…(+${rep.length - maxExampleChars} chars)` : rep }] : [],
    };
  });
  return {
    summary: { recordsShown: groups.reduce((n, g) => n + g.count, 0), groups: groups.length, source: 'log-analytics-reduce' },
    groups,
  };
}
