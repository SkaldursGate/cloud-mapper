// Compares this repository's scrub with the canonical copy in ops-tools, byte for byte:
// src/scrub/ against ../ops-tools/packages/scrub/src, and test/scrub/vectors/ against
// ../ops-tools/packages/scrub/test/vectors. Exit 0 identical, 1 different, 2 ops-tools is not there.
// ops-tools holds the canonical scrub (a fix lands there first, then is copied here unchanged);
// the vectors are generated here from the relay's code and copied there unchanged.
//
//   node tools/check-scrub-copy.mjs [--against <ops-tools dir>]

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const PAIRS = [
  { ours: join('src', 'scrub'), theirs: join('packages', 'scrub', 'src') },
  { ours: join('test', 'scrub', 'vectors'), theirs: join('packages', 'scrub', 'test', 'vectors') },
];

/** Problem strings for two folders' files (not subfolders); empty when identical. */
export function compareFolders(a, b) {
  const files = (d) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
  const fa = files(a);
  const fb = files(b);
  const problems = [];
  for (const f of fa) if (!fb.includes(f)) problems.push(`${f}: only in ${a}`);
  for (const f of fb) if (!fa.includes(f)) problems.push(`${f}: only in ${b}`);
  for (const f of fa.filter((x) => fb.includes(x))) {
    if (!readFileSync(join(a, f)).equals(readFileSync(join(b, f)))) problems.push(`${f}: differs`);
  }
  return problems;
}

/** @returns {{ found: boolean, problems: string[] }} */
export function checkAgainst(opsTools = join(ROOT, '..', 'ops-tools')) {
  if (!existsSync(join(opsTools, 'packages', 'scrub', 'src'))) return { found: false, problems: [] };
  return { found: true, problems: PAIRS.flatMap((p) => compareFolders(join(ROOT, p.ours), join(opsTools, p.theirs))) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const i = process.argv.indexOf('--against');
  const target = resolve(i > 0 ? process.argv[i + 1] : join(ROOT, '..', 'ops-tools'));
  const { found, problems } = checkAgainst(target);
  if (!found) {
    console.error(`no ops-tools scrub at ${target}`);
    process.exit(2);
  }
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log(`scrub and its vectors match ops-tools (${target})`);
}
