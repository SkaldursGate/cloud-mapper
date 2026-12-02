// Redaction policy: what happens to each field class. Default deny: an unknown class drops.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, isAbsolute } from 'node:path';

const POLICY_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'policies');
const ACTIONS = new Set(['keep', 'tokenize', 'drop']);

/**
 * @param {string} nameOrPath a preset name (`strict`) or a path to a policy JSON file
 * @returns {{ name: string, actionFor: (cls: string) => 'keep'|'tokenize'|'drop' }}
 */
export function loadPolicy(nameOrPath = 'strict') {
  const file = nameOrPath.endsWith('.json')
    ? (isAbsolute(nameOrPath) ? nameOrPath : join(process.cwd(), nameOrPath))
    : join(POLICY_DIR, `${nameOrPath}.json`);
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  for (const [cls, action] of Object.entries(doc.actions ?? {})) {
    if (!ACTIONS.has(action)) throw new Error(`policy ${doc.name}: unknown action "${action}" for class ${cls}`);
  }
  return {
    name: doc.name,
    actionFor: (cls) => doc.actions?.[cls] ?? 'drop',
  };
}
