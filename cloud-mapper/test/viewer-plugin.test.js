import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES } from './helpers.js';

// The viewer as a canvas-stack viewer plugin (canvas-relay docs/viewer-plugins.md). The canvas posts
// canvas/viewer-init, waits for canvas/viewer-ready, then posts canvas/artifact with the item as
// text. Checked in a browser against that protocol on 2026-11-27 (sandboxed, opaque origin, the
// relay's CSP); this guards the contract in the file, since the test suite has no browser.
const viewer = readFileSync(join(FIXTURES, '..', '..', 'src', 'render', 'viewer.html'), 'utf8');
const handler = viewer.slice(viewer.indexOf("window.addEventListener('message'"), viewer.indexOf('window.CloudMap ='));

test('viewer plugin: answers canvas/viewer-init with canvas/viewer-ready to its parent only', () => {
  assert.match(handler, /e\.source !== window\.parent\) return;/, 'messages are matched by source, never by origin');
  assert.match(handler, /m\.type === 'canvas\/viewer-init' && m\.version === 1/);
  assert.match(handler, /window\.parent\.postMessage\(\{ type: 'canvas\/viewer-ready', version: 1 \}, '\*'\)/, 'an opaque origin can only post to "*"');
});

test('viewer plugin: reads the item as text, draws only a render document, and says so otherwise', () => {
  assert.match(handler, /m\.type === 'canvas\/artifact' && m\.version === 1/);
  assert.match(handler, /typeof next === 'string'\) \{ try \{ next = JSON\.parse\(next\); \} catch/, 'payload is the stored text');
  assert.match(handler, /next\.format === 'cloud-mapper-render\/1'/);
  assert.match(handler, /\$\('empty'\)\.textContent = /, 'a wrong item gets a message, as text');
});

test('viewer plugin: a newer map from the same run updates in place; another run starts fresh', () => {
  assert.match(handler, /if \(doc && run !== itemRun\) \{ doc = null; selected = null; fitted = false; userMoved = false; \}/);
  assert.match(handler, /\} else if \(!doc\) \$\('empty'\)/, 'a bad update leaves the drawn map alone');
  assert.match(viewer, /const before = new Map\(\(doc\?\.nodes/, 'show() flashes nodes that gained marks');
});

test('viewer plugin: the host\'s theme wins over the system\'s, and nothing is loaded from anywhere', () => {
  assert.match(handler, /document\.documentElement\.dataset\.theme = m\.theme/);
  assert.match(viewer, /:root\[data-theme="dark"\] \{/);
  assert.match(viewer, /:root:not\(\[data-theme="light"\]\) \{/);
  assert.doesNotMatch(viewer, /<script[^>]+src=|<link[^>]+href=|@import|url\(\s*['"]?https?:/i, 'self-contained: the plugin CSP has no network');
  assert.doesNotMatch(handler, /innerHTML/, 'model-written reasons are text, never markup');
});
