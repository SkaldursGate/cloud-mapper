// Shared plumbing so every tool behaves the same way on the command line (see CONTRACT.md):
// flags through node:util parseArgs, JSON on stdout (compact unless --pretty), one line per
// error on stderr, and the same exit codes everywhere.

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';

export const EXIT = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  /** Refused to output something, e.g. a value that should not leave. */
  REFUSED: 3,
  /** Ran fine, and what it checked is not OK (a failed probe, a failed assertion). */
  FAILED: 4,
});

export class UsageError extends Error {}

/** An error whose message carries no input values, with the exit code to use. */
export class ToolError extends Error {
  constructor(message, exit = EXIT.ERROR) {
    super(message);
    this.exit = exit;
  }
}

/**
 * Build a tool's main(argv, io) → exit code.
 * @param {{
 *   name: string,
 *   usage: string,
 *   options?: Record<string, { type: 'string'|'boolean', multiple?: boolean, short?: string }>,
 *   positionals?: boolean,
 *   run: (values: object, positionals: string[], io: { stdin: any, stdout: any, stderr: any }) =>
 *     Promise<{ output?: unknown, text?: string, exit?: number, warnings?: string[] }>,
 * }} def
 */
export function defineTool(def) {
  const options = { ...def.options, pretty: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } };
  main.flags = Object.keys(options).filter((k) => k !== 'help');
  return main;
  async function main(argv, io = {}) {
    const stdout = io.stdout ?? process.stdout;
    const stderr = io.stderr ?? process.stderr;
    const stdin = io.stdin ?? process.stdin;
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options, allowPositionals: Boolean(def.positionals), strict: true });
    } catch (e) {
      // parseArgs messages name the flag, never a value.
      stderr.write(`${def.name}: ${e.message}\n${def.usage}\n`);
      return EXIT.USAGE;
    }
    if (parsed.values.help) {
      stdout.write(`${def.usage}\n`);
      return EXIT.OK;
    }
    try {
      const result = await def.run(parsed.values, parsed.positionals, { stdin, stdout, stderr });
      if (result.text !== undefined) stdout.write(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
      else if (result.output !== undefined) stdout.write(`${JSON.stringify(result.output, null, parsed.values.pretty ? 2 : 0)}\n`);
      for (const w of result.warnings ?? []) stderr.write(`${def.name}: warning: ${w}\n`);
      return result.exit ?? EXIT.OK;
    } catch (e) {
      if (e instanceof UsageError) {
        stderr.write(`${def.name}: ${e.message}\n${def.usage}\n`);
        return EXIT.USAGE;
      }
      // Only ToolError and UsageError messages are ours and value-free. Anything else (a library
      // error, a parse error) may quote input, so report its type only.
      const message = e instanceof ToolError ? e.message : `unexpected ${e?.name ?? 'error'}${e?.code ? ` (${e.code})` : ''}`;
      stderr.write(`${def.name}: ${message}\n`);
      return e instanceof ToolError ? e.exit : EXIT.ERROR;
    }
  }
}

/** Run main from a bin script. */
export async function runBin(main) {
  process.exitCode = await main(process.argv.slice(2));
}

/** Parse a whole-number flag, or return the default. */
export function intFlag(values, name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}`);
  return n;
}

/** Parse a duration like 90s, 15m, 6h or 2d into milliseconds. */
export function durationFlag(values, name, fallback) {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(raw);
  if (!m) throw new UsageError(`--${name} must look like 500ms, 30s, 15m, 6h or 2d`);
  const unit = { ms: 1, s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
  return Number(m[1]) * unit;
}

/** Read a file as text. The error names the file, never its contents. */
export function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    throw new ToolError(`could not read ${file}`);
  }
}

/** Read and parse a JSON file. JSON.parse errors quote input, so they are replaced. */
export function readJson(file) {
  return parseJson(readText(file), file);
}

export function parseJson(text, label = 'input') {
  try {
    return JSON.parse(text);
  } catch {
    throw new ToolError(`${label} is not valid JSON`);
  }
}

/** Read all of stdin (or the given stream) as text. */
export async function readStream(stream) {
  if (typeof stream === 'string') return stream;
  const chunks = [];
  for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** `--input <file>` if given, `-` or nothing means stdin. */
export async function readInput(values, stdin, flag = 'input') {
  const src = values[flag];
  if (src && src !== '-') return readText(src);
  return readStream(stdin);
}
