// The local resource graph. It holds REAL values and never leaves the machine; only the
// rendered, tokenized planner view does (src/output/).

import { KINDS, EVIDENCE, CONFIDENCE } from './kinds.js';

/**
 * @typedef {'safe'|'identifier'|'public-endpoint'|'internal-name'|'private-address'|'secret'} FieldClass
 * @typedef {{ name: string, value: string, class: FieldClass, segments?: string[] }} Attr
 *   `segments`: parts of a shown path that are names, hidden one by one (src/classify/path.js)
 * @typedef {{ edge: string, by: 'id'|'ip'|'host'|'ident', value: string, reverse?: boolean }} Ref
 *   `reverse` turns the edge around: a Kubernetes Service names its load balancer's IP, but the
 *   request flows from the load balancer to the Service.
 * @typedef {{
 *   id: string, key: string, name: string, kind: string, providerType: string,
 *   group: { subscription?: string, resourceGroup?: string, parent?: string },
 *   managed: 'own'|'external', attrs: Attr[], owns: { ip: string[], host: string[], cidr: string[], ident?: string[] },
 *   refs: Ref[], annotations: string[], reach?: 'internal'
 * }} GraphNode
 *   `reach: 'internal'`: reachable only from callers the graph does not hold (a ClusterIP
 *   Service), so never taken as a request path's entry point.
 * @typedef {{ from: string, to: string, type: string, evidence: string, confidence: string, via?: string[] }} GraphEdge
 *   `via`: the addresses an IP join matched on (real values, so never rendered). A load balancer
 *   reached on one frontend address forwards only to what that address serves (src/output/select.js).
 * @typedef {{ kind: 'ip'|'host'|'ident', value: string, from: string, edge: string, reverse?: boolean }} Suggestion
 */

export class Graph {
  constructor() {
    /** @type {Map<string, GraphNode>} */
    this.nodes = new Map();
    /** @type {GraphEdge[]} */
    this.edges = [];
    /** @type {Suggestion[]} unmatched references, offered as declared externals */
    this.suggestions = [];
    /** @type {import('../changes.js').ChangeEntry[]} recent changes, newest first */
    this.changes = [];
    /** @type {{ value: string, label: string }[]} generated names (pods, ReplicaSets, nodes): dictionary only, never shown */
    this.generatedNames = [];
    /** @type {string[]} the env file's readableNames: kept out of the dictionary */
    this.readableNames = [];
    /** @type {Map<string, GraphEdge>} */
    this._edgeByKey = new Map();
  }

  /** @param {GraphNode} node */
  addNode(node) {
    if (!KINDS.includes(node.kind)) throw new Error(`unknown kind "${node.kind}" for ${node.providerType}`);
    if (this.nodes.has(node.id)) return this.nodes.get(node.id);
    this.nodes.set(node.id, node);
    return node;
  }

  /** @param {GraphEdge} edge */
  addEdge(edge) {
    if (!this.nodes.has(edge.from) || !this.nodes.has(edge.to)) {
      throw new Error(`edge ${edge.type} references a missing node`);
    }
    if (edge.from === edge.to) return;
    if (!EVIDENCE.includes(edge.evidence)) throw new Error(`unknown evidence "${edge.evidence}"`);
    if (!CONFIDENCE.includes(edge.confidence)) throw new Error(`unknown confidence "${edge.confidence}"`);
    const k = `${edge.from}|${edge.to}|${edge.type}`;
    const existing = this._edgeByKey.get(k);
    if (existing) {
      // The same edge joined on another address: keep every address it was matched on.
      if (existing.via && edge.via) existing.via = [...new Set([...existing.via, ...edge.via])].sort();
      return;
    }
    const added = edge.via ? { ...edge, via: [...new Set(edge.via)].sort() } : edge;
    this._edgeByKey.set(k, added);
    this.edges.push(added);
  }

  /**
   * Gives every node a unique, readable key: its name; group/name when names collide; and
   * type/group/name when they still do (a Kubernetes Service and Deployment often share a name).
   */
  assignKeys() {
    const nodes = [...this.nodes.values()];
    const candidates = (n) => {
      const parent = n.group.parent ?? n.group.resourceGroup;
      const scoped = parent ? `${parent}/${n.name}` : n.name;
      return [n.name, scoped, `${n.providerType.split('/').pop()}/${scoped}`];
    };
    let level = new Map(nodes.map((n) => [n, 0]));
    for (let round = 0; round < 2; round += 1) {
      const counts = new Map();
      for (const n of nodes) { const k = candidates(n)[level.get(n)]; counts.set(k, (counts.get(k) ?? 0) + 1); }
      level = new Map(nodes.map((n) => {
        const l = level.get(n);
        return [n, counts.get(candidates(n)[l]) > 1 ? l + 1 : l];
      }));
    }
    for (const n of nodes) n.key = candidates(n)[level.get(n)];
  }

  /** Rebuilds a graph written by toJSON (graph.local.json); keys are kept as written. */
  static fromJSON(data) {
    const graph = new Graph();
    for (const n of data.nodes ?? []) graph.addNode(n);
    for (const e of data.edges ?? []) graph.addEdge(e);
    graph.suggestions.push(...(data.suggestions ?? []));
    graph.changes.push(...(data.changes ?? []));
    graph.generatedNames.push(...(data.generatedNames ?? []));
    graph.readableNames.push(...(data.readableNames ?? []));
    return graph;
  }

  toJSON() {
    return {
      nodes: [...this.nodes.values()],
      edges: this.edges,
      suggestions: this.suggestions,
      changes: this.changes,
      ...(this.generatedNames.length ? { generatedNames: this.generatedNames } : {}),
      ...(this.readableNames.length ? { readableNames: this.readableNames } : {}),
    };
  }
}
