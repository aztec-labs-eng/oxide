import { describe, expect, it } from '@jest/globals';

import { addEnsBinding } from './ens.js';
import { Resources } from './resources.js';

const REGISTRY = '0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e';
const MODULE = '0xbd787c30993919739659dd9df4ac69c2db090f45';
const SUPERSEDED = '0x1cc63c519b826fc829fe63489de5e92fdd66b302';
const DEPLOYER = '0x8c5ee3f90ca6d24ed2e2c1817f0caee89e521601';

/** A context whose ENS registry answers `resolver` with `named` and `owner` with `owner`. */
function contextFor(options: {
  named: string;
  owner?: string;
  ensDomain?: string;
  ensRegistry?: string;
  ensVersion?: string;
  deployer?: string;
}) {
  const { named, owner = DEPLOYER, ensDomain = 'zk.money', ensRegistry = REGISTRY, ensVersion = 'v1' } = options;
  return {
    spec: {
      environment: 'prod',
      l1: { deployer: { address: options.deployer ?? DEPLOYER } },
      manifest: {
        ensDomain,
        ...(ensRegistry ? { ensRegistry } : {}),
        ...(ensVersion ? { ensVersion } : {}),
      },
    },
    contracts: { sipaResolver: { address: MODULE } },
    client: {
      getCode: () => Promise.resolve('0x60'),
      readContract: ({ functionName }: { functionName: string }) =>
        Promise.resolve(functionName === 'resolver' ? named : owner),
    },
  } as never;
}

describe('addEnsBinding', () => {
  it('is complete when ENS already names the resolution module', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: MODULE }), [])!;
    const observation = await resources.byId.get(id)!.observe();
    expect(observation.complete).toBe(true);
    expect(observation.blocked).toBeUndefined();
  });

  it('converges a name still pointing at a superseded module', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: SUPERSEDED }), [])!;
    const observation = await resources.byId.get(id)!.observe();
    expect(observation.complete).toBe(false);
    // The deployer holds the name, so this is a plain write rather than something to escalate.
    expect(observation.blocked).toBeUndefined();
    expect(observation.delta).toMatchObject({ resolver: MODULE });
  });

  it('blocks rather than attempting a write the deployer cannot land', async () => {
    const resources = new Resources();
    const context = contextFor({ named: SUPERSEDED, owner: '0x000000000000000000000000000000000000dead' });
    const id = addEnsBinding(resources, context, [])!;
    const observation = await resources.byId.get(id)!.observe();
    expect(observation.complete).toBe(false);
    expect(observation.blocked).toMatch(/is held by 0x0+dead, not the deployer/);
  });

  it('declares nothing for an environment that names no domain', () => {
    const resources = new Resources();
    expect(addEnsBinding(resources, contextFor({ named: MODULE, ensDomain: '' }), [])).toBeUndefined();
    expect(resources.byId.size).toBe(0);
  });

  it('refuses a named domain whose registry is unknown, rather than leaving it unmanaged', () => {
    const resources = new Resources();
    expect(() => addEnsBinding(resources, contextFor({ named: MODULE, ensRegistry: '' }), [])).toThrow(
      /has no manifest\.ensRegistry.*ens-registry/s,
    );
  });

  // Defaulting to v1 would read the wrong storage on a v2 per-name registry and report the record as correct.
  it('refuses a named domain whose ENS version is unknown', () => {
    const resources = new Resources();
    expect(() => addEnsBinding(resources, contextFor({ named: MODULE, ensVersion: '' }), [])).toThrow(
      /has no manifest\.ensVersion.*ens-version/s,
    );
  });

  it('names both fields when neither is configured', () => {
    const resources = new Resources();
    const context = contextFor({ named: MODULE, ensRegistry: '', ensVersion: '' });
    expect(() => addEnsBinding(resources, context, [])).toThrow(
      /has no manifest\.ensRegistry and manifest\.ensVersion/,
    );
  });
});
