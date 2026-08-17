import { describe, expect, it } from '@jest/globals';

import { ENV_GRAPH, type GraphNode, topologicalOrder } from './env_graph.js';

const node = (id: string, needs: string[] = []): GraphNode => ({
  id,
  unit: 'env',
  needs,
  command: id,
  scope: 'env',
});

describe('the environment graph', () => {
  it('is acyclic and orders every node after what it needs', () => {
    const ordered = topologicalOrder();
    expect(ordered).toHaveLength(ENV_GRAPH.length);
    const at = new Map(ordered.map(({ node: n }, i) => [n.id, i]));
    for (const { node: n } of ordered) {
      for (const need of n.needs) {
        expect(at.get(need)!).toBeLessThan(at.get(n.id)!);
      }
    }
  });

  it('puts the three bootstraps in the first wave, with nothing between them', () => {
    const wave0 = topologicalOrder()
      .filter(o => o.depth === 0)
      .map(o => o.node.id);
    expect(wave0).toEqual(['bootstrap:protocol', 'bootstrap:relayer', 'bootstrap:resolver']);
  });

  it('keeps the cutover last — it is the only user-visible change in the estate', () => {
    const ordered = topologicalOrder();
    expect(ordered[ordered.length - 1].node.id).toBe('resolver:cutover');
  });

  it('routes the FPC funding through the relayer, which is the edge the protocol used to hide', () => {
    const fundFpc = ENV_GRAPH.find(n => n.id === 'env:fund-fpc')!;
    expect(fundFpc.needs).toContain('relayer:apply');
    const at = new Map(topologicalOrder().map(({ node: n }, i) => [n.id, i]));
    expect(at.get('relayer:apply')!).toBeLessThan(at.get('env:fund-fpc')!);
  });

  it('rejects an edge naming a node that does not exist', () => {
    expect(() => topologicalOrder([node('a', ['ghost'])])).toThrow(/needs 'ghost'/);
  });

  it('rejects a cycle rather than ordering it arbitrarily', () => {
    expect(() => topologicalOrder([node('a', ['b']), node('b', ['a'])])).toThrow(/cycle/);
  });
});
