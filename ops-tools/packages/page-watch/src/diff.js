// Line diff (longest common subsequence) grouped into hunks with a little context. For very
// large inputs it falls back to comparing line sets, which loses order but stays fast.

const LCS_LIMIT = 4_000_000;

function lcsOps(a, b) {
  // Trim the common head and tail first; most page changes are small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops = a.slice(0, start).map((line) => ['=', line]);
  if (midA.length * midB.length > LCS_LIMIT) return null;
  const n = midA.length;
  const m = midB.length;
  const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i][j] = midA[i] === midB[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (midA[i] === midB[j]) { ops.push(['=', midA[i]]); i += 1; j += 1; }
    else if (table[i + 1][j] >= table[i][j + 1]) { ops.push(['-', midA[i]]); i += 1; }
    else { ops.push(['+', midB[j]]); j += 1; }
  }
  while (i < n) ops.push(['-', midA[i++]]);
  while (j < m) ops.push(['+', midB[j++]]);
  for (const line of a.slice(endA)) ops.push(['=', line]);
  return ops;
}

/**
 * @returns {{ added: number, removed: number, hunks: { context: string[], removed: string[], added: string[] }[], approximate?: true }}
 */
export function diffLines(before, after, { context = 1 } = {}) {
  const a = before ? before.split('\n') : [];
  const b = after ? after.split('\n') : [];
  const ops = lcsOps(a, b);
  if (!ops) {
    const inA = new Set(a);
    const inB = new Set(b);
    const removed = a.filter((l) => !inB.has(l));
    const added = b.filter((l) => !inA.has(l));
    return { added: added.length, removed: removed.length, hunks: removed.length || added.length ? [{ context: [], removed, added }] : [], approximate: true };
  }
  const hunks = [];
  let current = null;
  let recent = [];
  for (const [op, line] of ops) {
    if (op === '=') {
      current = null;
      recent.push(line);
      if (recent.length > context) recent.shift();
      continue;
    }
    if (!current) {
      current = { context: context ? [...recent] : [], removed: [], added: [] };
      hunks.push(current);
      recent = [];
    }
    (op === '-' ? current.removed : current.added).push(line);
  }
  return {
    added: hunks.reduce((n, h) => n + h.added.length, 0),
    removed: hunks.reduce((n, h) => n + h.removed.length, 0),
    hunks,
  };
}
