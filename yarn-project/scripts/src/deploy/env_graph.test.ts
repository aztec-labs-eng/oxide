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
  interaction: 'automatic',
  childApproval: 'none',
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

  it('starts at world pre, then runs its secrets and the three bootstrap trees', () => {
    const waves = (depth: number) =>
      topologicalOrder()
        .filter(o => o.depth === depth)
        .map(o => o.node.id);
    expect(ENV_GRAPH).toHaveLength(28);
    expect(waves(0)).toEqual(['pre:bootstrap']);
    expect(waves(1)).toEqual(['protocol:bootstrap', 'relayer:bootstrap', 'resolver:bootstrap', 'world:secrets']);
    expect(waves(2)).toContain('post:bootstrap');
  });

  it('builds images beside the funding middle, gated only by the bootstraps', () => {
    const build = ENV_GRAPH.find(n => n.id === 'build:images')!;
    expect(build.needs).toEqual(['pre:bootstrap', 'protocol:bootstrap', 'resolver:bootstrap', 'relayer:bootstrap']);
    expect(build.commandFor('staging')).toBe('oxide build --env staging --remote');
    expect(build.perVersion).toBe(false);
    for (const consumer of ['resolver:apply', 'protocol:enclave-fleet', 'relayer:apply']) {
      expect(ENV_GRAPH.find(n => n.id === consumer)!.needs).toContain('build:images');
    }
    expect(build.preconditions!({ env: 'staging' })[0]!.producedBy).toBe('pre:bootstrap');
  });

  it('keeps the cutover last — it is the only user-visible change in the estate', () => {
    const ordered = topologicalOrder();
    expect(ordered[ordered.length - 1].node.id).toBe('resolver:cutover');
  });

  it('declares interactive and manual nodes explicitly', () => {
    expect(ENV_GRAPH.filter(n => n.interaction === 'interactive').map(n => n.id)).toEqual([
      'world:secrets',
      'protocol:secrets',
      'resolver:secrets',
      'relayer:secrets',
    ]);
    expect(ENV_GRAPH.filter(n => n.manual).map(n => n.id)).toEqual(['resolver:seed', 'env:fund']);
  });

  it('routes the FPC funding through the relayer, which is the edge the protocol used to hide', () => {
    const fundFpc = ENV_GRAPH.find(n => n.id === 'env:fund-fpc')!;
    expect(fundFpc.needs).toContain('relayer:apply');
    expect(fundFpc.needs).toContain('env:uniswap-pool');
    expect(fundFpc.commandFor('staging', 'v4')).toBe('oxide env fund-fpc --env staging --version v4 --wait-minutes 0');
  });

  it('serializes Uniswap pool creation after every earlier protocol-deployer transaction', () => {
    const pool = ENV_GRAPH.find(n => n.id === 'env:uniswap-pool')!;
    expect(pool.needs).toContain('protocol:fund-subsidies');
    expect(pool.commandFor('staging', 'v4')).toBe('oxide env uniswap-pool --env staging --version v4');
  });

  it('seeds a version before the first version deploy step', () => {
    const byId = new Map(ENV_GRAPH.map(n => [n.id, n]));
    expect(byId.get('protocol:seed')!.commandFor('staging', 'v4')).toBe(
      'oxide protocol seed --env staging --version v4',
    );
    expect(byId.get('protocol:portal-contracts')!.needs).toContain('protocol:seed');
    expect(byId.get('env:fund')!.needs).toContain('protocol:seed');
    expect(byId.get('protocol:root-contracts')!.needs).toContain('env:fund');
  });

  it('defers the live Aztec rollup check until resolver seeding has run', () => {
    const l2 = ENV_GRAPH.find(n => n.id === 'protocol:l2-contracts')!;
    const checks = l2.preconditions!({ env: 'staging', version: 'v1' });
    expect(checks.find(check => check.name === 'rollup-version-pin')?.producedBy).toBe('resolver:seed');
    expect(checks.find(check => check.name === 'deployer-holds-fee-asset')?.producedBy).toBe('env:fund');
  });

  it('seeds world-owned inputs after world pre and before the protocol version', () => {
    const byId = new Map(ENV_GRAPH.map(n => [n.id, n]));
    const secrets = byId.get('world:secrets')!;
    expect(secrets.needs).toEqual(['pre:bootstrap']);
    expect(secrets.commandFor('staging')).toBe('oxide world secrets --env staging');
    expect(secrets.interaction).toBe('interactive');
    expect(byId.get('protocol:seed')!.needs).toContain('world:secrets');
  });

  it('runs the SIPA broadcaster only through resolver apply', () => {
    expect(ENV_GRAPH.some(n => n.id === 'resolver:sipa-broadcaster')).toBe(false);
    expect(ENV_GRAPH.find(n => n.id === 'relayer:apply')!.needs).toContain('resolver:apply');
    expect(ENV_GRAPH.find(n => n.id === 'resolver:cutover')!.needs).toContain('resolver:apply');
  });

  it('publishes one complete deployment only after protocol, resolver, and relayer identity exist', () => {
    const publish = ENV_GRAPH.find(n => n.id === 'env:publish-deployment')!;
    expect(publish.commandFor('staging', 'v4')).toBe('oxide env publish --env staging --version v4');
    expect(publish.needs).toEqual(['protocol:smoke', 'resolver:apply', 'relayer:seed']);
    expect(ENV_GRAPH.find(n => n.id === 'relayer:apply')!.needs).toContain('env:publish-deployment');
    expect(ENV_GRAPH.find(n => n.id === 'resolver:cutover')!.needs).toContain('env:publish-deployment');
  });

  it('serializes protocol steps that sign with the deployer', () => {
    const fundSubsidies = ENV_GRAPH.find(n => n.id === 'protocol:fund-subsidies')!;
    expect(fundSubsidies.needs).toContain('protocol:l2-contracts');
  });

  it('never puts two protocol-deployer broadcasters in one wave — they would race the nonce', () => {
    // Every node whose command sends an L1 transaction from the protocol deployer key. fleet-launch
    // is on the list for its fee-juice bridge and PCR0 approval, smoke for its mint + deposit.
    const broadcasters = new Set([
      'protocol:root-contracts',
      'protocol:portal-contracts',
      'protocol:l2-contracts',
      'protocol:fund-subsidies',
      'protocol:fleet-launch',
      'protocol:smoke',
      'env:uniswap-pool',
      'env:fund-fpc',
    ]);
    for (const id of broadcasters) {
      expect(ENV_GRAPH.some(n => n.id === id)).toBe(true);
    }
    for (const wave of wavesOf(ENV_GRAPH)) {
      const signing = wave.filter(n => broadcasters.has(n.id)).map(n => n.id);
      expect(signing.length).toBeLessThanOrEqual(1);
    }
  });

  it('renders a command with the environment and version in it, not placeholders', () => {
    const byId = new Map(ENV_GRAPH.map(n => [n.id, n]));
    expect(byId.get('protocol:portal-contracts')!.commandFor('dev', 'v1')).toBe(
      'oxide protocol deploy --env dev --version v1 --only portal-contracts',
    );
    expect(byId.get('resolver:apply')!.commandFor('dev', 'v1')).toBe('oxide resolver apply --env dev');
    expect(byId.get('resolver:seed')!.commandFor('staging', 'v1')).toBe(
      'oxide resolver seed --env staging --aztec-node-url … --ens-domain … --ens-registry …',
    );
    expect(byId.get('relayer:bootstrap')!.commandFor('dev')).toBe('oxide relayer bootstrap --env dev');
    expect(byId.get('protocol:root-contracts')!.commandFor('dev', 'v1')).toBe('oxide protocol contracts --env dev');
  });

  it('checks ENS before resolver apply outside production', () => {
    const resolverApply = ENV_GRAPH.find(n => n.id === 'resolver:apply')!;
    const names = (env: 'dev' | 'staging') => resolverApply.preconditions!({ env }).map(check => check.name);
    expect(names('staging')).toContain('resolver-liveness-consistent');
    expect(names('dev')).toContain('ens-domain-seeded');
    expect(names('staging')).toContain('ens-domain-seeded');
  });

  it('marks exactly the per-release nodes as needing a version', () => {
    const perVersion = ENV_GRAPH.filter(n => n.perVersion).map(n => n.id);
    expect(perVersion).toEqual([
      'protocol:seed',
      'env:fund',
      'protocol:portal-contracts',
      'protocol:l2-contracts',
      'protocol:enclave-fleet',
      'protocol:fleet-launch',
      'protocol:fund-subsidies',
      'env:uniswap-pool',
      'protocol:smoke',
      'env:publish-deployment',
      'relayer:seed',
      'relayer:apply',
      'env:fund-fpc',
      'resolver:cutover',
    ]);
  });

  it('forwards approval only to child commands that explicitly accept --yes', () => {
    expect(ENV_GRAPH.filter(n => n.childApproval === 'yes').map(n => n.id)).toEqual([
      'pre:bootstrap',
      'protocol:bootstrap',
      'resolver:bootstrap',
      'relayer:bootstrap',
      'post:bootstrap',
      'env:fund',
      'protocol:root-contracts',
      'protocol:portal-contracts',
      'protocol:l2-contracts',
      'protocol:enclave-fleet',
      'protocol:fleet-launch',
      'protocol:fund-subsidies',
      'env:uniswap-pool',
      'protocol:smoke',
      'env:publish-deployment',
    ]);
    expect(ENV_GRAPH.filter(n => n.id.endsWith(':secrets')).every(n => n.childApproval === 'none')).toBe(true);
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
    const some = ['resolver:cutover', 'relayer:bootstrap', 'protocol:portal-contracts'].map(id => byId.get(id)!);
    expect(wavesOf(some).map(w => w.map(n => n.id))).toEqual([
      ['relayer:bootstrap'],
      ['protocol:portal-contracts'],
      ['resolver:cutover'],
    ]);
  });

  it('tags every precondition with a producer the apply selection can resolve', () => {
    // `oxide env apply` skips a check only when producedBy is an exact selected node id. 'build' is
    // the one deliberate out-of-graph producer (`oxide build` is a prerequisite, not a node).
    const outOfGraph = new Set(['build']);
    const selection = new Set(ENV_GRAPH.map(n => n.id));
    const unresolved = ENV_GRAPH.flatMap(n =>
      (n.preconditions?.({ env: 'dev', version: 'v1' }) ?? [])
        .filter(p => p.producedBy && !outOfGraph.has(p.producedBy) && !selection.has(p.producedBy))
        .map(p => `${n.id}: ${p.name} <- ${p.producedBy}`),
    );
    expect(unresolved).toEqual([]);
  });

  it('checks the complete account substrate before world pre without claiming an in-graph producer', () => {
    const pre = ENV_GRAPH.find(n => n.id === 'pre:bootstrap')!;
    const checks = pre.preconditions!({ env: 'staging' });
    expect(checks).toHaveLength(1);
    expect(checks[0]!.name).toContain('canonical account prerequisites');
    expect(checks[0]!.producedBy).toBeUndefined();
  });

  it('rejects an edge naming a node that does not exist', () => {
    expect(() => topologicalOrder([node('a', ['ghost'])])).toThrow(/needs 'ghost'/);
  });

  it('rejects a cycle rather than ordering it arbitrarily', () => {
    expect(() => topologicalOrder([node('a', ['b']), node('b', ['a'])])).toThrow(/cycle/);
  });
});

describe('the destroy inverses', () => {
  it('reconciles recorded destroy protections before removing anything', () => {
    expect(DESTROY_SEQUENCE[0]).toMatchObject({
      id: 'protection-reconcile',
      command: 'env reconcile-destroy',
      kind: 'teardown-hygiene',
    });
  });

  it('runs every inverse the rows declare, and nothing else', () => {
    const declared = [...declaredInverses().keys()].sort();
    const sequenced = DESTROY_SEQUENCE.filter(s => s.kind === 'graph-inverse')
      .map(s => s.command)
      .sort();
    expect(sequenced).toEqual(declared);
  });

  it('revokes retained-key workload grants before destroying any bootstrap tree', () => {
    const grants = DESTROY_SEQUENCE.findIndex(step => step.id === 'key-grants');
    expect(grants).toBeGreaterThan(DESTROY_SEQUENCE.findIndex(step => step.id === 'version'));
    for (const id of ['relayer-tree', 'resolver-tree', 'protocol-tree']) {
      expect(grants).toBeLessThan(DESTROY_SEQUENCE.findIndex(step => step.id === id));
    }
    expect(DESTROY_SEQUENCE[grants]?.kind).toBe('teardown-hygiene');
  });

  it('purges ephemeral secret residue only after every Terraform root', () => {
    expect(DESTROY_SEQUENCE.at(-1)).toMatchObject({
      id: 'secret-residue',
      command: 'env purge-secret-residue',
      kind: 'teardown-hygiene',
    });
  });

  it('runs each command once, however many nodes name it', () => {
    const commands = DESTROY_SEQUENCE.map(s => s.command);
    expect(new Set(commands).size).toBe(commands.length);
    expect(declaredInverses().get('protocol teardown --complete')).toHaveLength(5);
  });

  it('brings the world pre root down last, since it is the substrate every tree stands on', () => {
    expect(DESTROY_SEQUENCE.filter(step => step.kind === 'graph-inverse').at(-1)?.command).toBe(
      'world bootstrap destroy --only pre',
    );
  });

  it('brings the world post root down before the resolver tree, whose VPC the peering blocks', () => {
    const commands = DESTROY_SEQUENCE.map(s => s.command);
    expect(commands.indexOf('world bootstrap destroy --only post')).toBeLessThan(
      commands.indexOf('resolver bootstrap destroy'),
    );
  });

  it('marks the version teardown as the only per-release inverse', () => {
    expect(DESTROY_SEQUENCE.filter(s => s.perVersion).map(s => s.command)).toEqual(['protocol teardown --complete']);
  });

  it('makes a node with no inverse give a reason', () => {
    for (const n of ENV_GRAPH) {
      if (typeof n.inverse === 'string') {
        continue;
      }
      const reason = 'none' in n.inverse ? n.inverse.none : n.inverse.missing;
      expect(reason.trim()).not.toBe('');
    }
  });

  it('holds the known-uncovered nodes to the seeded slots', () => {
    const missing = ENV_GRAPH.filter(n => typeof n.inverse === 'object' && 'missing' in n.inverse).map(n => n.id);
    expect(missing).toEqual([
      'world:secrets',
      'protocol:secrets',
      'resolver:secrets',
      'relayer:secrets',
      'env:publish-deployment',
    ]);
  });
});
