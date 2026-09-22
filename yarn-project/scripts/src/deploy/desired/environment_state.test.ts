import { describe, expect, it } from '@jest/globals';

import { addEnvironmentStateHandles } from './environment_state.js';
import { Resources } from './resources.js';

const RESOLVER = '0xbd787C30993919739659dD9DF4Ac69c2db090f45';
const SUPERSEDED = '0x1cc63c519b826fc829fe63489de5e92fdd66b302';
const REGISTRY = '0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e';

class ParameterNotFound extends Error {
  override name = 'ParameterNotFound';
}

/** A context whose SSM holds `recorded`, keyed by the handle's last path segment. */
function contextFor(recorded: Record<string, string>, puts: { Name: string; Value: string }[] = []) {
  return {
    spec: { environment: 'prod' },
    contracts: {
      nameRegistry: { address: REGISTRY },
      sipaResolver: { address: RESOLVER },
    },
    aws: {
      ssm: {
        send: (command: { input: { Name: string; Value?: string } }) => {
          const key = command.input.Name.split('/').pop()!;
          if (command.input.Value !== undefined) {
            puts.push({ Name: command.input.Name, Value: command.input.Value });
            return Promise.resolve({});
          }
          if (!(key in recorded)) {
            return Promise.reject(new ParameterNotFound(key));
          }
          return Promise.resolve({ Parameter: { Value: recorded[key] } });
        },
      },
    },
  } as never;
}

describe('addEnvironmentStateHandles', () => {
  it('is complete when every handle already names the deployed contract', async () => {
    const resources = new Resources();
    const context = contextFor({ 'name-registry': REGISTRY, 'sipa-resolver': RESOLVER });
    const id = addEnvironmentStateHandles(resources, context, []);
    expect((await resources.byId.get(id)!.observe()).complete).toBe(true);
  });

  // The outage this resource exists for: the deploy moved the module and the handle kept naming the old one.
  it('republishes a handle left naming a superseded contract', async () => {
    const resources = new Resources();
    const puts: { Name: string; Value: string }[] = [];
    const context = contextFor({ 'name-registry': REGISTRY, 'sipa-resolver': SUPERSEDED }, puts);
    const node = resources.byId.get(addEnvironmentStateHandles(resources, context, []))!;

    const observation = await node.observe();
    expect(observation.complete).toBe(false);
    expect(observation.delta).toMatchObject({
      handles: [{ handle: '/oxide/prod/shared/sipa-resolver', to: RESOLVER.toLowerCase() }],
    });

    await node.apply!();
    expect(puts).toEqual([{ Name: '/oxide/prod/shared/sipa-resolver', Value: RESOLVER.toLowerCase() }]);
  });

  it('publishes a handle that was never written', async () => {
    const resources = new Resources();
    const puts: { Name: string; Value: string }[] = [];
    const context = contextFor({ 'name-registry': REGISTRY }, puts);
    const node = resources.byId.get(addEnvironmentStateHandles(resources, context, []))!;

    expect((await node.observe()).complete).toBe(false);
    await node.apply!();
    expect(puts).toEqual([{ Name: '/oxide/prod/shared/sipa-resolver', Value: RESOLVER.toLowerCase() }]);
  });

  it('declares nothing for a contract the deploy does not know', () => {
    const resources = new Resources();
    const context = contextFor({ 'name-registry': REGISTRY, 'sipa-resolver': RESOLVER });
    const id = addEnvironmentStateHandles(resources, context, []);
    const inputs = resources.byId.get(id)!.declaration.inputs as { handles: { name: string }[] };
    expect(inputs.handles.map(h => h.name)).toEqual([
      '/oxide/prod/shared/name-registry',
      '/oxide/prod/shared/sipa-resolver',
    ]);
  });
});
