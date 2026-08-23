import { describe, expect, it } from '@jest/globals';

import {
  DESTROY_SEQUENCE,
  ENV_GRAPH,
  type GraphNode,
  declaredInverses,
  topologicalOrder,
  wavesOf,
} from './env_graph.js';

const node = (id: string, needs: string[] = []): GraphNode => ({
  id,
  unit: id.split(':')[0],
  needs,
  perVersion: false,
  manual: false,
  inverse: { none: 'a test fixture builds nothing.' },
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

  // A manual node truncates the walk: every node after it is skipped and needs a --from resume. With the
  // relayer signer generated there is nothing left that only a person can supply, so one pass reaches the
  // cutover. Anything that reintroduces a `0x…` command has to justify stopping the whole estate.
  it('leaves no node waiting on a value only a person has', () => {
    expect(ENV_GRAPH.filter(n => n.manual).map(n => n.id)).toEqual([]);
  });

  it('routes the FPC funding through the relayer, which is the edge the protocol used to hide', () => {
    const fundFpc = ENV_GRAPH.find(n => n.id === 'env:fund-fpc')!;
    expect(fundFpc.needs).toContain('relayer:apply');
    const at = new Map(topologicalOrder().map(({ node: n }, i) => [n.id, i]));
    expect(at.get('relayer:apply')!).toBeLessThan(at.get('env:fund-fpc')!);
  });

  it('renders a command with the environment and version in it, not placeholders', () => {
    const byId = new Map(ENV_GRAPH.map(n => [n.id, n]));
    expect(byId.get('protocol:portal-contracts')!.commandFor('dev', 'v1')).toBe(
      'oxide version deploy --env dev --version v1 --only portal-contracts',
    );
    expect(byId.get('resolver:apply')!.commandFor('dev', 'v1')).toBe('oxide resolver apply --env dev');
    expect(byId.get('bootstrap:relayer')!.commandFor('dev')).toBe('oxide bootstrap --env dev --tree relayer');
    // A protocol node the environment holds once. Scope comes from the command, so the id's unit cannot drag
    // a `--version` onto a command that takes none.
    expect(byId.get('protocol:root-contracts')!.commandFor('dev', 'v1')).toBe('oxide contracts --env dev');
  });

  it('marks exactly the per-release nodes as needing a version', () => {
    const perVersion = ENV_GRAPH.filter(n => n.perVersion).map(n => n.id);
    expect(perVersion).toEqual([
      'protocol:portal-contracts',
      'protocol:l2-contracts',
      'protocol:enclave-fleet',
      'protocol:fleet-launch',
      'protocol:fund-subsidies',
      'protocol:smoke',
      'protocol:publish-version',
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
    const some = ['resolver:cutover', 'bootstrap:relayer', 'protocol:portal-contracts'].map(id => byId.get(id)!);
    expect(wavesOf(some).map(w => w.map(n => n.id))).toEqual([
      ['bootstrap:relayer'],
      ['protocol:portal-contracts'],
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

describe('the destroy inverses', () => {
  // The forward walk is derived from the rows and the reverse walk used to be a list beside them. This is the
  // cross-check that was absent when infra/resolver/services sat in no destroy wave.
  it('runs every inverse the rows declare, and nothing else', () => {
    const declared = [...declaredInverses().keys()].sort();
    const sequenced = DESTROY_SEQUENCE.map(s => s.command).sort();
    expect(sequenced).toEqual(declared);
  });

  it('runs each command once, however many nodes name it', () => {
    const commands = DESTROY_SEQUENCE.map(s => s.command);
    expect(new Set(commands).size).toBe(commands.length);
    expect(declaredInverses().get('version teardown --complete')).toHaveLength(5);
  });

  it('brings the protocol tree down last, since it holds what the others attach to', () => {
    expect(DESTROY_SEQUENCE[DESTROY_SEQUENCE.length - 1].command).toBe('bootstrap destroy --tree oxide');
  });

  it('marks the version teardown as the only per-release inverse', () => {
    expect(DESTROY_SEQUENCE.filter(s => s.perVersion).map(s => s.command)).toEqual(['version teardown --complete']);
  });

  // A reason, not an empty field. The type already forces the decision; this only refuses a blank one.
  it('makes a node with no inverse give a reason', () => {
    for (const n of ENV_GRAPH) {
      if (typeof n.inverse === 'string') {
        continue;
      }
      const reason = 'none' in n.inverse ? n.inverse.none : n.inverse.missing;
      expect(reason.trim()).not.toBe('');
    }
  });

  // Four nodes, still two facts: nothing deletes a secret, and nothing removes a manifest entry. The
  // seeding node split per tree, which lengthened the list without uncovering anything new. Pinned so a
  // real gap is a failing test rather than a discovery at the next teardown; shortening this list is the
  // work, lengthening it is a decision.
  it('holds the known-uncovered nodes to the seeded slots and the manifest', () => {
    const missing = ENV_GRAPH.filter(n => typeof n.inverse === 'object' && 'missing' in n.inverse).map(n => n.id);
    expect(missing).toEqual(['env:secrets', 'resolver:secrets', 'relayer:secrets', 'protocol:publish-version']);
  });
});
