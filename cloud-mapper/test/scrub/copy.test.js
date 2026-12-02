import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkAgainst } from '../../tools/check-scrub-copy.mjs';

// ops-tools holds the canonical scrub; this copy must not drift from it. Skipped where ops-tools
// is not checked out beside this repository (a lone clone, an image build).
test('src/scrub and the vectors match the canonical copy in ops-tools', (t) => {
  const { found, problems } = checkAgainst();
  if (!found) return t.skip('../ops-tools is not checked out beside this repository');
  assert.deepEqual(problems, [], 'scrub drifted from ops-tools: change it there first, then copy it here unchanged');
});
