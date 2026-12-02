// Evidence bundles: the files a run produced or looked at, in one tar.gz with a manifest of
// SHA-256 hashes, so a person can be handed exactly what an agent saw and check nothing changed.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep, isAbsolute } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { ToolError } from '@ops-tools/core/cli';
import { writeTar, readTar } from './tar.js';

export const MANIFEST = 'manifest.json';
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Every regular file under the given paths, relative to root, refusing links and escapes. */
export function collectFiles(root, paths) {
  const rootReal = realpathSync(root);
  const files = new Map();
  const visit = (abs) => {
    const st = lstatSync(abs, { throwIfNoEntry: false });
    const rel = relative(rootReal, abs);
    if (!st) throw new ToolError(`not found: ${rel || '.'}`);
    if (st.isSymbolicLink()) throw new ToolError(`refusing a symbolic link: ${rel.split(sep).join('/')}`);
    if (st.isDirectory()) {
      for (const name of readdirSync(abs).sort()) visit(join(abs, name));
      return;
    }
    if (!st.isFile()) throw new ToolError(`not a regular file: ${rel.split(sep).join('/')}`);
    files.set(rel.split(sep).join('/'), abs);
  };
  for (const p of paths) {
    const abs = resolve(rootReal, p);
    const rel = relative(rootReal, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new ToolError('paths must be inside --root');
    visit(abs);
  }
  if (files.has(MANIFEST)) throw new ToolError(`${MANIFEST} is reserved for the bundle's own manifest`);
  return [...files].sort(([a], [b]) => a.localeCompare(b));
}

/**
 * @param {{ root: string, paths: string[], note?: string, createdAt: Date }} p
 * @returns {{ archive: Buffer, manifest: object }}
 */
export function createPack({ root, paths, note, createdAt }) {
  const files = collectFiles(root, paths);
  if (!files.length) throw new ToolError('no files to pack');
  const entries = files.map(([path, abs]) => ({ path, data: readFileSync(abs) }));
  const manifest = {
    format: 'evidence-pack/1',
    createdAt: createdAt.toISOString(),
    ...(note ? { note } : {}),
    files: entries.map((e) => ({ path: e.path, size: e.data.length, sha256: sha256(e.data) })),
  };
  const tar = writeTar([{ path: MANIFEST, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) }, ...entries], Math.floor(createdAt.getTime() / 1000));
  return { archive: gzipSync(tar, { level: 9 }), manifest };
}

/** Check every file against the manifest, and that nothing extra is in the bundle. */
export function verifyPack(archive) {
  let entries;
  try {
    entries = readTar(gunzipSync(archive));
  } catch (e) {
    return { ok: false, problems: [{ path: '', problem: `not a readable tar.gz (${e.code ?? e.message})` }] };
  }
  const manifestEntry = entries.find((e) => e.path === MANIFEST);
  if (!manifestEntry) return { ok: false, problems: [{ path: MANIFEST, problem: 'missing' }] };
  let manifest;
  try { manifest = JSON.parse(manifestEntry.data.toString('utf8')); } catch { return { ok: false, problems: [{ path: MANIFEST, problem: 'not valid JSON' }] }; }
  const problems = [];
  const inArchive = new Map(entries.filter((e) => e.path !== MANIFEST).map((e) => [e.path, e]));
  for (const f of manifest.files ?? []) {
    const e = inArchive.get(f.path);
    if (!e) { problems.push({ path: f.path, problem: 'listed but missing' }); continue; }
    inArchive.delete(f.path);
    if (e.data.length !== f.size) problems.push({ path: f.path, problem: 'size differs' });
    else if (sha256(e.data) !== f.sha256) problems.push({ path: f.path, problem: 'hash differs' });
  }
  for (const path of inArchive.keys()) problems.push({ path, problem: 'not in manifest' });
  return { ok: problems.length === 0, createdAt: manifest.createdAt, note: manifest.note, files: manifest.files?.length ?? 0, problems, archiveSha256: sha256(archive) };
}
