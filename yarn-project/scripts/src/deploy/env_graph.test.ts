import { describe, expect, it } from '@jest/globals';

import { ENV_GRAPH, type GraphNode, topologicalOrder, wavesOf } from './env_graph.js';

const node = (id: string, needs: string[] = []): GraphNode => ({
  id,
  unit: id.split(':')[0],
  needs,
  perVersion: false,
  manual: false,
  commandFor: () => id,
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

  it('renders a command with the environment and version in it, not placeholders', () => {
    const byId = new Map(ENV_GRAPH.map(n => [n.id, n]));
    expect(byId.get('protocol:01-l1')!.commandFor('dev', 'v1')).toBe(
      'oxide version deploy --env dev --version v1 --only 01-l1',
    );
    expect(byId.get('resolver:apply')!.commandFor('dev', 'v1')).toBe('oxide resolver apply --env dev');
    expect(byId.get('bootstrap:relayer')!.commandFor('dev')).toBe('oxide bootstrap --env dev --tree relayer');
  });

  it('marks exactly the per-release nodes as needing a version', () => {
    const perVersion = ENV_GRAPH.filter(n => n.perVersion).map(n => n.id);
    expect(perVersion).toEqual([
      'protocol:01-l1',
      'protocol:02-l2',
      'protocol:03-enclave-fleet',
      'protocol:04-register',
      'protocol:05-fund-subsidies',
      'protocol:06-smoke',
      'protocol:07-publish',
      'relayer:seed',
      'relayer:apply',
      'env:fund-fpc',
      'resolver:cutover',
    ]);
  });

  it('groups the three bootstraps into one wave, so they converge together', () => {
    const [first] = wavesOf(ENV_GRAPH);
    expect(first.map(n => n.id)).toEqual(['bootstrap:protocol', 'bootstrap:relayer', 'bootstrap:resolver']);
  });

  it('never puts a node in the same wave as something it needs', () => {
    for (const wave of wavesOf(ENV_GRAPH)) {
      const ids = new Set(wave.map(n => n.id));
      for (const n of wave) {
        expect(n.needs.filter(need => ids.has(need))).toEqual([]);
      }
    }
  });

  it('groups only what it was given, keeping wave order', () => {
    const byId = new Map(ENV_GRAPH.map(n => [n.id, n]));
    const some = ['resolver:cutover', 'bootstrap:relayer', 'protocol:01-l1'].map(id => byId.get(id)!);
    expect(wavesOf(some).map(w => w.map(n => n.id))).toEqual([
      ['bootstrap:relayer'],
      ['protocol:01-l1'],
      ['resolver:cutover'],
    ]);
  });

  it('rejects an edge naming a node that does not exist', () => {
    expect(() => topologicalOrder([node('a', ['ghost'])])).toThrow(/needs 'ghost'/);
  });

  it('rejects a cycle rather than ordering it arbitrarily', () => {
    expect(() => topologicalOrder([node('a', ['b']), node('b', ['a'])])).toThrow(/cycle/);
  });
});
