import { describe, expect, it } from '@jest/globals';
import { namehash } from 'viem/ens';

import { addEnsBinding } from './ens.js';
import { Resources } from './resources.js';

const REGISTRY = '0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e';
const MODULE = '0xbd787c30993919739659dd9df4ac69c2db090f45';
const SUPERSEDED = '0x1cc63c519b826fc829fe63489de5e92fdd66b302';
const DEPLOYER = '0x8c5ee3f90ca6d24ed2e2c1817f0caee89e521601';
const TOKEN_ID = 42n;

/** A context whose ENS registry answers `resolver` with `named` and `owner` with `owner`. */
function contextFor(options: {
  named: string;
  owner?: string;
  ensDomain?: string;
  ensRegistry?: string;
  ensVersion?: string;
  deployer?: string;
  code?: string;
  writes?: { address: string; functionName: string; args: unknown[] }[];
}) {
  const { named, owner = DEPLOYER, ensDomain = 'zk.money', ensRegistry = REGISTRY, ensVersion = 'v1' } = options;
  const writeContract = (call: { address: string; functionName: string; args: unknown[] }) => {
    options.writes?.push(call);
    return Promise.resolve('0xhash');
  };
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
      getCode: () => Promise.resolve(options.code ?? '0x60'),
      readContract: ({ functionName }: { functionName: string }) => {
        if (functionName === 'resolver' || functionName === 'getResolver') {
          return Promise.resolve(named);
        }
        if (functionName === 'findTokenId') {
          return Promise.resolve(TOKEN_ID);
        }
        return Promise.resolve(owner);
      },
      waitForTransactionReceipt: () => Promise.resolve({ status: 'success' }),
    },
    signer: () => Promise.resolve({ account: { address: DEPLOYER }, wallet: { chain: null, writeContract } }),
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

  // Blocked rather than thrown: an unresolvable ENS record must stop the rollout without stopping every unrelated
  // target in the environment from planning.
  it('blocks a named domain whose registry is unknown, rather than leaving it unmanaged', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: MODULE, ensRegistry: '' }), [])!;
    const observation = await resources.byId.get(id)!.observe();
    expect(observation.complete).toBe(false);
    expect(observation.blocked).toMatch(/has no manifest\.ensRegistry.*deployments\/prod\.json/s);
  });

  // Defaulting to v1 would read the wrong storage on a v2 per-name registry and report the record as correct.
  it('blocks a named domain whose ENS version is unknown', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: MODULE, ensVersion: '' }), [])!;
    expect((await resources.byId.get(id)!.observe()).blocked).toMatch(
      /has no manifest\.ensVersion.*deployments\/prod\.json/s,
    );
  });

  it('names both fields when neither is configured', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: MODULE, ensRegistry: '', ensVersion: '' }), [])!;
    expect((await resources.byId.get(id)!.observe()).blocked).toMatch(
      /has no manifest\.ensRegistry and manifest\.ensVersion/,
    );
  });

  // `setResolver` against an address with no code succeeds and changes nothing, so an apply would report progress
  // while the record stayed wrong.
  it('blocks when the recorded registry has no code on this chain', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: SUPERSEDED, code: '0x' }), [])!;
    const observation = await resources.byId.get(id)!.observe();
    expect(observation.complete).toBe(false);
    expect(observation.blocked).toMatch(/has no code on this chain/);
  });

  it('reads a v2 per-name registry by label and converges it', async () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: SUPERSEDED, ensVersion: 'v2' }), [])!;
    const observation = await resources.byId.get(id)!.observe();
    expect(observation.complete).toBe(false);
    expect(observation.blocked).toBeUndefined();
  });

  it('writes setResolver keyed by node on v1 and by token id on v2', async () => {
    for (const [version, key] of [
      ['v1', namehash('zk.money')],
      ['v2', TOKEN_ID],
    ] as const) {
      const writes: { address: string; functionName: string; args: unknown[] }[] = [];
      const resources = new Resources();
      const context = contextFor({ named: SUPERSEDED, ensVersion: version, writes });
      await resources.byId.get(addEnsBinding(resources, context, [])!)!.apply!();
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ address: REGISTRY, functionName: 'setResolver' });
      expect(writes[0].args).toEqual([key, MODULE]);
    }
  });

  it('moves the record only after the gateway is configured for the module', () => {
    const resources = new Resources();
    const id = addEnsBinding(resources, contextFor({ named: SUPERSEDED }), ['environment/infrastructure'])!;
    const declaration = resources.byId.get(id)!.declaration;
    expect(declaration.phase).toBe('cutover');
    expect(declaration.dependencies).toContain('environment/infrastructure');
  });
});
