import { describe, expect, it } from '@jest/globals';
import { namehash } from 'viem/ens';

import { addEnsStateHandles, addEnvironmentStateHandles } from './environment_state.js';
import { Resources } from './resources.js';

const RESOLVER = '0xbd787C30993919739659dD9DF4Ac69c2db090f45';
const SUPERSEDED = '0x1cc63c519b826fc829fe63489de5e92fdd66b302';
const REGISTRY = '0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e';

class ParameterNotFound extends Error {
  override name = 'ParameterNotFound';
}

/** A context whose SSM starts at `recorded` and records writes back into it, keyed by the handle's last segment. */
function contextFor(recorded: Record<string, string>, failOn?: string, ensDomain = '') {
  return {
    spec: { environment: 'prod', manifest: { ensDomain } },
    contracts: { nameRegistry: { address: REGISTRY }, sipaResolver: { address: RESOLVER } },
    aws: {
      ssm: {
        send: (command: { input: { Name: string; Value?: string } }) => {
          const key = command.input.Name.split('/').pop()!;
          if (command.input.Value !== undefined) {
            if (key === failOn) {
              return Promise.reject(new Error(`SSM unavailable for ${key}`));
            }
            recorded[key] = command.input.Value;
            return Promise.resolve({});
          }
          return key in recorded
            ? Promise.resolve({ Parameter: { Value: recorded[key] } })
            : Promise.reject(new ParameterNotFound(key));
        },
      },
    },
  } as never;
}

const nodesOf = (resources: Resources, ids: string[]) => ids.map(id => resources.byId.get(id)!);

describe('addEnvironmentStateHandles', () => {
  it('is complete when every handle already names the deployed contract', async () => {
    const resources = new Resources();
    const ids = addEnvironmentStateHandles(
      resources,
      contextFor({ 'name-registry': REGISTRY, 'sipa-resolver': RESOLVER }),
      [],
    );
    for (const node of nodesOf(resources, ids)) {
      expect((await node.observe()).complete).toBe(true);
    }
  });

  // The outage this resource exists for: the deploy moved the module and the handle kept naming the old one.
  it('republishes a handle left naming a superseded contract, and reads back complete', async () => {
    const recorded = { 'name-registry': REGISTRY, 'sipa-resolver': SUPERSEDED };
    const resources = new Resources();
    const ids = addEnvironmentStateHandles(resources, contextFor(recorded), []);
    const node = resources.byId.get('environment/state/handles/sipa-resolver')!;

    expect((await node.observe()).complete).toBe(false);
    await node.apply!();
    expect(recorded['sipa-resolver']).toBe(RESOLVER.toLowerCase());
    expect((await node.observe()).complete).toBe(true);
    // The handles it did not touch are untouched.
    expect(recorded['name-registry']).toBe(REGISTRY);
    expect(ids).toContain('environment/state/handles/name-registry');
  });

  it('publishes a handle that was never written', async () => {
    const recorded: Record<string, string> = { 'name-registry': REGISTRY };
    const resources = new Resources();
    addEnvironmentStateHandles(resources, contextFor(recorded), []);
    const node = resources.byId.get('environment/state/handles/sipa-resolver')!;

    expect((await node.observe()).state).toEqual({ recorded: null });
    await node.apply!();
    expect(recorded['sipa-resolver']).toBe(RESOLVER.toLowerCase());
  });

  // One resource per handle, so a run that fails partway leaves the handles it did write complete and the rest
  // retryable. A single resource writing all of them would observe state its own saved plan no longer matches.
  it('keeps a failed handle retryable without disturbing the ones already written', async () => {
    const recorded = { 'name-registry': SUPERSEDED, 'sipa-resolver': SUPERSEDED };
    const resources = new Resources();
    addEnvironmentStateHandles(resources, contextFor(recorded, 'sipa-resolver'), []);
    const registry = resources.byId.get('environment/state/handles/name-registry')!;
    const resolver = resources.byId.get('environment/state/handles/sipa-resolver')!;

    await registry.apply!();
    await expect(resolver.apply!()).rejects.toThrow(/SSM unavailable/);

    expect((await registry.observe()).complete).toBe(true);
    expect((await resolver.observe()).complete).toBe(false);
  });

  it('follows the contract it names and does not move before cutover', () => {
    const resources = new Resources();
    addEnvironmentStateHandles(resources, contextFor({}), ['environment/infrastructure']);
    const declaration = resources.byId.get('environment/state/handles/sipa-resolver')!.declaration;
    expect(declaration.phase).toBe('cutover');
    expect(declaration.dependencies).toEqual(['environment/contracts/sipaResolver', 'environment/infrastructure']);
  });

  it('declares nothing for a contract the deploy does not know', () => {
    const resources = new Resources();
    const ids = addEnvironmentStateHandles(resources, contextFor({}), []);
    expect(ids).toEqual(['environment/state/handles/name-registry', 'environment/state/handles/sipa-resolver']);
  });
});

describe('addEnsStateHandles', () => {
  const ENS_BINDING = 'environment/ens/resolver';

  // The domain is recorded only in the spec, so a handle left from an earlier domain is republished from it.
  it('republishes the ENS domain and its namehash from the spec', async () => {
    const recorded = { 'ens-domain': 'old.eth', 'ens-node': namehash('old.eth') };
    const resources = new Resources();
    const ids = addEnsStateHandles(resources, contextFor(recorded, undefined, 'zk.money'), ENS_BINDING, []);
    expect(ids).toEqual(['environment/state/handles/ens-domain', 'environment/state/handles/ens-node']);

    for (const node of nodesOf(resources, ids)) {
      expect((await node.observe()).complete).toBe(false);
      await node.apply!();
      expect((await node.observe()).complete).toBe(true);
    }
    expect(recorded).toEqual({ 'ens-domain': 'zk.money', 'ens-node': namehash('zk.money') });
  });

  // namehash does not fold case, so a domain handle that differs only in case names another node. A reader that hashes
  // the recorded domain would then query a name the deploy never bound.
  it('republishes a domain handle that differs from the spec only in case', async () => {
    const recorded = { 'ens-domain': 'ZK.money', 'ens-node': namehash('zk.money') };
    const resources = new Resources();
    addEnsStateHandles(resources, contextFor(recorded, undefined, 'zk.money'), ENS_BINDING, []);
    const node = resources.byId.get('environment/state/handles/ens-domain')!;

    expect((await node.observe()).complete).toBe(false);
    await node.apply!();
    expect(recorded['ens-domain']).toBe('zk.money');
  });

  it('follows the ENS binding, so it does not name a domain before its record names the module', () => {
    const resources = new Resources();
    const ids = addEnsStateHandles(resources, contextFor({}, undefined, 'zk.money'), ENS_BINDING, [
      'environment/infrastructure',
    ]);
    for (const node of nodesOf(resources, ids)) {
      expect(node.declaration.phase).toBe('cutover');
      expect(node.declaration.dependencies).toEqual([ENS_BINDING, 'environment/infrastructure']);
    }
  });

  it('declares nothing for an environment without a domain', () => {
    const resources = new Resources();
    expect(addEnsStateHandles(resources, contextFor({}), undefined, [])).toEqual([]);
    expect(resources.byId.size).toBe(0);
  });
});
