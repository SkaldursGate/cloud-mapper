// Compares packages/scrub/src with another copy of scrub (default: cloud-mapper's src/scrub beside
// this repository) file by file, byte for byte. Exit 0 identical, 1 different, 2 the other copy is
// not there. ops-tools holds the canonical copy: a fix lands here first and is copied over.
//
//   node scripts/check-scrub-copy.mjs [--against <dir>]

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OURS = join(ROOT, 'packages', 'scrub', 'src');

export function compareCopies(a, b) {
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

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const i = process.argv.indexOf('--against');
  const theirs = resolve(i > 0 ? process.argv[i + 1] : join(ROOT, '..', 'cloud-mapper', 'src', 'scrub'));
  if (!existsSync(theirs)) {
    console.error(`no scrub copy at ${theirs}`);
    process.exit(2);
  }
  const problems = compareCopies(OURS, theirs);
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  console.log(`scrub copies are identical (${theirs})`);
}
