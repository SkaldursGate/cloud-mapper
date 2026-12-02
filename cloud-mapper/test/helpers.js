import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const readFixture = (name) => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'));

/** Edges as readable `from -type-> to` strings using real node names. */
export function edgeStrings(graph) {
  const name = (id) => graph.nodes.get(id).name;
  return graph.edges.map((e) => `${name(e.from)} -${e.type}-> ${name(e.to)} [${e.evidence}]`);
}
