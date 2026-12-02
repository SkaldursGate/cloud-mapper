// Collects every packages/*/tool.json into catalog.json after validating each against
// schemas/tool.schema.json, plus checks a schema cannot express (a flag-dependent output level
// must name a real flag and cover every value it accepts).
//
//   node scripts/build-catalog.mjs                 write catalog.json (this repository's tools)
//   node scripts/build-catalog.mjs --check         fail (exit 1) if catalog.json is out of date
//   node scripts/build-catalog.mjs --with <tool.json>... --out <file>
//                                                  a combined catalog with other repositories'
//                                                  manifests (cloud-mapper), e.g. for an image build;
//                                                  catalog.json itself stays this repository's only

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// A {byFlag, cases} field must name a real flag and list every value it accepts, its default included.
function checkByFlag(problems, where, cmd, field, spec, what) {
  const flag = cmd.flags.find((f) => f.name === spec.byFlag);
  if (!flag) { problems.push(`${where}: ${field}.byFlag ${spec.byFlag} is not one of its flags`); return false; }
  const cases = Object.keys(spec.cases);
  const accepted = flag.type === 'boolean' ? ['true', 'false'] : Array.isArray(flag.enum) ? flag.enum.map(String) : null;
  if (accepted) {
    for (const e of accepted) if (!cases.includes(e)) problems.push(`${where}: ${field}.cases has no ${what} for ${spec.byFlag} ${e}`);
    for (const c of cases) if (!accepted.includes(c)) problems.push(`${where}: ${field}.cases names ${c}, which ${spec.byFlag} does not accept`);
  }
  if (flag.default !== undefined && !cases.includes(String(flag.default))) problems.push(`${where}: ${field}.cases has no ${what} for the default ${flag.default}`);
  return true;
}

/** Checks beyond the schema. Returns problem strings. */
export function crossCheck(manifest, label) {
  const problems = [];
  for (const cmd of manifest.commands ?? []) {
    const where = `${label} command "${cmd.name}"`;
    const v = cmd.values;
    if (v && typeof v === 'object' && !checkByFlag(problems, where, cmd, 'values', v, 'level')) continue;
    const ct = cmd.stdout?.contentType;
    if (ct && typeof ct === 'object') checkByFlag(problems, where, cmd, 'stdout.contentType', ct, 'media type');
    const realOut = v === 'real' || (v && typeof v === 'object' && Object.values(v.cases).includes('real'));
    if (cmd.redactWith && !realOut) problems.push(`${where}: redactWith is set but stdout is never real`);
    const files = cmd.files ?? [];
    if (cmd.redactWith && !files.some((f) => f.path === cmd.redactWith)) {
      problems.push(`${where}: redactWith ${cmd.redactWith} is not one of its files (list it, with from if an earlier command wrote it)`);
    }

    for (const f of cmd.flags) {
      if (f.pattern === undefined) continue;
      if (f.type === 'boolean' || f.type === 'integer') { problems.push(`${where}: ${f.name} is ${f.type} and cannot have a pattern`); continue; }
      let re;
      try { re = new RegExp(f.pattern); } catch { problems.push(`${where}: ${f.name} pattern is not a valid regex`); continue; }
      if (f.default !== undefined && !re.test(String(f.default))) problems.push(`${where}: ${f.name} default does not match its pattern`);
    }

    const r = cmd.remoteEffects;
    if (r !== undefined) {
      if (r === 'none' && cmd.network.length) problems.push(`${where}: remoteEffects none, but network lists destinations`);
      if (r !== 'none' && !cmd.network.length) problems.push(`${where}: remoteEffects ${r}, but network is empty`);
      if ((r === 'writes') !== (cmd.sideEffects === 'external-writes')) problems.push(`${where}: remoteEffects writes and sideEffects external-writes go together`);
    }

    const earlier = new Set();
    for (const q of cmd.requires ?? []) {
      if (!cmd.flags.some((f) => f.name === q.through)) problems.push(`${where}: requires.through ${q.through} is not one of its flags`);
      if (q.tool === undefined || q.tool === manifest.name) {
        const target = manifest.commands.find((c) => c.name === q.command);
        if (q.command === cmd.name || !target) problems.push(`${where}: requires command "${q.command}", which this tool does not have`);
        else if (target.lifetime === 'until-stopped') problems.push(`${where}: requires command "${q.command}", which runs until stopped and never finishes first`);
        earlier.add(q.command);
      } else {
        earlier.add(`${q.tool} ${q.command}`);
      }
    }
    for (const f of files.filter((x) => x.namedIn !== undefined)) {
      if (!cmd.flags.some((x) => x.name === f.namedIn)) { problems.push(`${where}: file ${f.path} is namedIn ${f.namedIn}, which is not one of its flags`); continue; }
      const holder = files.find((x) => x !== f && x.path.startsWith(`<${f.namedIn.slice(2)}>`));
      if (!holder) problems.push(`${where}: file ${f.path} is namedIn ${f.namedIn}, but no file entry is named by ${f.namedIn}`);
      else if (holder.values !== 'local-only') problems.push(`${where}: file ${f.path} is namedIn ${f.namedIn}, whose file is not local-only`);
    }
    for (const f of files.filter((x) => x.from !== undefined)) {
      if (!earlier.has(f.from)) problems.push(`${where}: file ${f.path} is from "${f.from}", which is not in requires`);
    }
  }
  return problems;
}

/** Checks of a package's runtime field against what is on disk. */
function runtimeCheck(root, dir, manifest, label) {
  const problems = [];
  if (!manifest.runtime) return [`${label}: runtime is missing`];
  const engines = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines?.node;
  if (manifest.runtime.node !== engines) problems.push(`${label}: runtime.node ${manifest.runtime.node} differs from the engines field ${engines}`);
  if (!existsSync(join(root, 'packages', dir, manifest.runtime.entry))) problems.push(`${label}: runtime.entry ${manifest.runtime.entry} does not exist`);
  return problems;
}

function validator(root) {
  const schema = JSON.parse(readFileSync(join(root, 'schemas', 'tool.schema.json'), 'utf8'));
  return new Ajv2020({ allErrors: true, strict: false }).compile(schema);
}

function check(validate, manifest, label) {
  if (!validate(manifest)) return validate.errors.map((e) => `${label} ${e.instancePath || '/'} ${e.message}`);
  return crossCheck(manifest, label);
}

export function buildCatalog(root = ROOT, { extra = [] } = {}) {
  const validate = validator(root);
  const tools = [];
  const problems = [];
  for (const dir of readdirSync(join(root, 'packages')).sort()) {
    const file = join(root, 'packages', dir, 'tool.json');
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const found = check(validate, manifest, `packages/${dir}/tool.json`);
    const pkg = JSON.parse(readFileSync(join(root, 'packages', dir, 'package.json'), 'utf8'));
    if (manifest.version !== pkg.version) found.push(`packages/${dir}/tool.json version ${manifest.version} differs from package.json ${pkg.version}`);
    if (!found.length) found.push(...runtimeCheck(root, dir, manifest, `packages/${dir}/tool.json`));
    if (found.length) problems.push(...found);
    else tools.push(manifest);
  }
  for (const file of extra) {
    let manifest;
    try { manifest = JSON.parse(readFileSync(file, 'utf8')); } catch { problems.push(`${file}: not readable JSON`); continue; }
    const found = check(validate, manifest, file);
    if (tools.some((t) => t.name === manifest.name)) found.push(`${file}: a tool named ${manifest.name} is already in the catalog`);
    if (found.length) problems.push(...found);
    else tools.push(manifest);
  }
  return { catalog: { schema: 'schemas/tool.schema.json', tools }, problems };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const extra = args.flatMap((a, i) => (a === '--with' ? [args[i + 1]] : []));
  const outAt = args.indexOf('--out');
  if (extra.length && outAt < 0) {
    console.error('--with needs --out: catalog.json holds this repository\'s tools only');
    process.exit(2);
  }
  const { catalog, problems } = buildCatalog(ROOT, { extra });
  if (problems.length) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  const text = `${JSON.stringify(catalog, null, 2)}\n`;
  const out = outAt >= 0 ? args[outAt + 1] : join(ROOT, 'catalog.json');
  if (args.includes('--check')) {
    const current = existsSync(out) ? readFileSync(out, 'utf8') : '';
    if (current !== text) {
      console.error('catalog.json is out of date: run npm run catalog');
      process.exit(1);
    }
    console.log(`catalog.json is current (${catalog.tools.length} tools)`);
  } else {
    writeFileSync(out, text);
    console.log(`wrote ${out} (${catalog.tools.length} tools)`);
  }
}
