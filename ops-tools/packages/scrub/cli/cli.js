// The scrub command line. Lives outside src/ on purpose: src/ is a byte copy of cloud-mapper's
// src/scrub (see ../README.md), and this file is ops-tools' own.

import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync, renameSync } from 'node:fs';
import { defineTool, readInput, readJson, readText, UsageError, ToolError, EXIT } from '@ops-tools/core/cli';
import { scrubText, checkForLeaks, LeakError, PLACEHOLDER_RE, restoreText as restoreTokens, dictionaryFromJson, tokenFileFromJson, tokenFileToJson } from '../src/index.js';

const USAGE = `usage: scrub [tokenize] --token <token.json> [--dictionary <dictionary.json>] [--detect [--allow-patterns <file>]]
                       [--mapping <mapping.json>] [--input <file>]
       scrub restore --mapping <mapping.json> [--input <file>]
       scrub check [--dictionary <dictionary.json>] [--input <file>]
       scrub new-token --out <token.json> [--run-id <id>] [--force]

tokenize (default): replace every dictionary value with its keyed token; with --detect also every
  email, JWT, GUID, IP address, IBAN, card number, phone number and host name found by shape
  (--allow-patterns: one regex per line for values to keep); then refuse (exit 3, nothing on
  stdout) if a dictionary value or a GUID-, IPv4- or email-shaped string is left.
  Same token.json and dictionary as a cloud-mapper scan: same tokens as its map.
  --mapping adds token -> value pairs to that file (created mode 0600), for restore.
restore: put real values back into text that carries tokens (a model's answer). Local use only.
check: the leak check alone, as JSON; exit 0 clean, 3 something would leak.
new-token: write a fresh run key and run id (mode 0600).
Use --detect for text nobody wrote a dictionary for (logs, command output). Detection is by shape
only: a bare name or a free-form id is never found. See src/README.md.`;

const PRIVATE = { mode: 0o600 };

function readDictionary(file) {
  if (!file) return new Map();
  try {
    return dictionaryFromJson(readJson(file));
  } catch (e) {
    throw e instanceof ToolError ? e : new ToolError(`${file}: ${e.message}`);
  }
}

function readToken(file) {
  try {
    return tokenFileFromJson(readJson(file));
  } catch (e) {
    throw e instanceof ToolError ? e : new ToolError(`${file}: ${e.message}`);
  }
}

function writePrivateJson(file, value) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, PRIVATE);
  renameSync(tmp, file);
}

/** Merge new token -> value pairs into a mapping file, keeping what is there. */
export function mergeMapping(file, mapping) {
  const current = existsSync(file) ? readJson(file) : {};
  if (!current || typeof current !== 'object' || Array.isArray(current)) throw new ToolError(`${file} is not a mapping (a JSON object of token -> value)`);
  for (const [token, value] of mapping) {
    if (current[token] !== undefined && current[token] !== value) throw new ToolError(`${file} already maps a token to a different value: different run keys mixed?`);
    current[token] = value;
  }
  writePrivateJson(file, current);
}

/** scrub's restoreText, plus a count of tokens the mapping did not know. */
export function restoreText(text, mapping) {
  const out = restoreTokens(text, mapping);
  const unknown = [...out.matchAll(new RegExp(PLACEHOLDER_RE.source, 'g'))].length;
  return { text: out, unknown };
}

export const main = defineTool({
  name: 'scrub',
  usage: USAGE,
  positionals: true,
  options: {
    input: { type: 'string' },
    dictionary: { type: 'string' },
    token: { type: 'string' },
    mapping: { type: 'string' },
    out: { type: 'string' },
    'run-id': { type: 'string' },
    force: { type: 'boolean' },
    detect: { type: 'boolean' },
    'allow-patterns': { type: 'string' },
  },
  async run(values, positionals, io) {
    const [command = 'tokenize', ...extra] = positionals;
    if (extra.length) throw new UsageError('unexpected arguments');

    if (command === 'new-token') {
      if (!values.out) throw new UsageError('new-token needs --out');
      if (existsSync(values.out) && !values.force) throw new ToolError('--out exists; pass --force to replace the run key');
      const runId = values['run-id'] ?? '';
      writePrivateJson(values.out, tokenFileToJson({ key: randomBytes(32), runId }));
      return { output: { out: values.out, runId } };
    }

    if (command === 'check') {
      const result = checkForLeaks(await readInput(values, io.stdin), readDictionary(values.dictionary));
      return { output: result, exit: result.ok ? EXIT.OK : EXIT.REFUSED };
    }

    if (command === 'restore') {
      if (!values.mapping) throw new UsageError('restore needs --mapping');
      const mapping = readJson(values.mapping);
      const { text, unknown } = restoreText(await readInput(values, io.stdin), mapping);
      return { text, warnings: unknown ? [`${unknown} token(s) not in the mapping were left as they are`] : [] };
    }

    if (command === 'tokenize') {
      if (!values.token) throw new UsageError('tokenize needs --token (make one with scrub new-token, or use a scan\'s token.json)');
      const run = readToken(values.token);
      if (values['allow-patterns'] && !values.detect) throw new UsageError('--allow-patterns goes with --detect');
      const detect = values.detect ? { allowPatterns: values['allow-patterns'] ? readText(values['allow-patterns']) : undefined } : false;
      let result;
      try {
        result = scrubText(await readInput(values, io.stdin), readDictionary(values.dictionary), run, { detect });
      } catch (e) {
        if (e instanceof LeakError) throw new ToolError(e.message, EXIT.REFUSED);
        throw e;
      }
      if (values.mapping) mergeMapping(values.mapping, result.mapping);
      return { text: result.text };
    }

    throw new UsageError('command must be tokenize, restore, check or new-token');
  },
});
