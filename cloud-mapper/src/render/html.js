// Puts a render document into the viewer page (src/render/viewer.html). The page is static: the
// document goes in as JSON in a data block, and `watch` adds a loader that fetches it live instead.

import { readFileSync } from 'node:fs';

const TEMPLATE_URL = new URL('./viewer.html', import.meta.url);
const SLOT = '/*__MAP_DATA__*/null';
let template;

const viewer = () => (template ??= readFileSync(TEMPLATE_URL, 'utf8'));

// Inside a <script> block only `<` (closing tags), U+2028 and U+2029 can break out or break parsing.
const LS = new RegExp(String.fromCharCode(0x2028), "g");
const PS = new RegExp(String.fromCharCode(0x2029), "g");
const embeddable = (json) => json.replace(/</g, '\\u003c').replace(LS, '\\u2028').replace(PS, '\\u2029');

/** @param {string} docJson a serialized render document, already tokenized and leak-checked */
export function renderHtml(docJson) {
  const page = viewer();
  if (!page.includes(SLOT)) throw new Error('viewer template has no data slot');
  return page.replace(SLOT, () => embeddable(docJson.trim()));
}

// Fetches the document from the serving origin and refetches on each server event.
const LIVE_LOADER = `<script>
(() => {
  const t = new URLSearchParams(location.search).get('t') || '';
  const q = '?t=' + encodeURIComponent(t);
  const load = () => fetch('/doc' + q, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((d) => d && CloudMap.show(d)).catch(() => CloudMap.setStale(true));
  CloudMap.setLive(true);
  load();
  const es = new EventSource('/events' + q);
  es.addEventListener('changed', load);
  es.onopen = () => CloudMap.setStale(false);
  es.onerror = () => CloudMap.setStale(true);
})();
</script>
</body>`;

/** The viewer with no embedded document and the live loader. */
export function liveHtml() {
  return viewer().replace(/<\/body>\s*<\/html>\s*$/, `${LIVE_LOADER}\n</html>\n`);
}
