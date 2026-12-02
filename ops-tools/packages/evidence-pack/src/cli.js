import { createHash } from 'node:crypto';
import { writeFileSync, renameSync, readFileSync, existsSync } from 'node:fs';
import { defineTool, UsageError, ToolError, EXIT } from '@ops-tools/core/cli';
import { createPack, verifyPack } from './pack.js';

const USAGE = `usage: evidence-pack create --out <file.tar.gz> [--root <dir>] [--note <text>] <path>...
       evidence-pack verify <file.tar.gz>
create: packs the files (directories are walked) with manifest.json listing each file's size
        and SHA-256. Paths are relative to --root (default: the current directory); symbolic
        links and paths outside --root are refused. --force overwrites an existing --out.
verify: checks every file against the manifest. Exit 0 intact, 4 something differs.
The bundle holds the files as they are: real values stay real.`;

export function makeMain({ now = () => new Date() } = {}) {
  return defineTool({
    name: 'evidence-pack',
    usage: USAGE,
    positionals: true,
    options: {
      out: { type: 'string' },
      root: { type: 'string' },
      note: { type: 'string' },
      force: { type: 'boolean' },
    },
    async run(values, positionals) {
      const [command, ...rest] = positionals;
      if (command === 'create') {
        if (!values.out) throw new UsageError('create needs --out');
        if (!rest.length) throw new UsageError('create needs at least one path');
        if (existsSync(values.out) && !values.force) throw new ToolError('--out exists; pass --force to overwrite');
        const { archive, manifest } = createPack({ root: values.root ?? process.cwd(), paths: rest, note: values.note, createdAt: now() });
        const tmp = `${values.out}.tmp`;
        writeFileSync(tmp, archive);
        renameSync(tmp, values.out);
        return {
          output: {
            out: values.out,
            files: manifest.files.length,
            bytes: manifest.files.reduce((n, f) => n + f.size, 0),
            archiveBytes: archive.length,
            archiveSha256: createHash('sha256').update(archive).digest('hex'),
          },
        };
      }
      if (command === 'verify') {
        if (rest.length !== 1) throw new UsageError('verify takes one archive');
        let archive;
        try { archive = readFileSync(rest[0]); } catch { throw new ToolError(`could not read ${rest[0]}`); }
        const result = verifyPack(archive);
        return { output: result, exit: result.ok ? EXIT.OK : EXIT.FAILED };
      }
      throw new UsageError('first argument must be create or verify');
    },
  });
}

export const main = makeMain();
