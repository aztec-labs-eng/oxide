import { startAnvil } from '@aztec/ethereum/test';

import { CANONICAL_ENTRY_POINT_V08, addBeneficiary, readResolverOperator } from '@oxide/l1-contracts';
import { NameRegistryAbi, OxideAccountFactoryAbi } from '@oxide/l1-contracts/artifacts.js';

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { type Address, type PublicClient, createPublicClient, createWalletClient, http, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { CREATE2_DEPLOYER, CREATE2_DEPLOYER_CODE_HASH } from '../steps/l1_tuple.js';
import { addFunderBinding } from './allowlist.js';
import { applyResources } from './apply.js';
import type { DesiredContext } from './context.js';
import { addCutover } from './cutover.js';
import { addEnvironmentContracts, predictEnvironment } from './environment_contracts.js';
import type { addL2Resources } from './l2_resources.js';
import { assertApplicable, digest, savePlan } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import { Resources } from './resources.js';
import { ResolvedSecret } from './secrets.js';
import { DesiredEnvironmentSchema } from './spec.js';

const deployer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const zeroCode = '0x00';
let anvil: Awaited<ReturnType<typeof startAnvil>>;
let client: PublicClient;
let wallet: ReturnType<typeof createWalletClient>;

beforeAll(async () => {
  anvil = await startAnvil({ port: 0, hardfork: 'osaka' });
  client = createPublicClient({ chain: foundry, transport: http(anvil.rpcUrl) });
  wallet = createWalletClient({ account: deployer, chain: foundry, transport: http(anvil.rpcUrl) });
  expect(keccak256((await client.getCode({ address: CREATE2_DEPLOYER }))!)).toBe(CREATE2_DEPLOYER_CODE_HASH);
}, 60000);
afterAll(async () => {
  await anvil?.stop();
});

function generation(name: string) {
  const input = JSON.parse(readFileSync(new URL('../../../../../deployments/staging.json', import.meta.url), 'utf8'));
  const spec = DesiredEnvironmentSchema.parse({
    ...input,
    l1: {
      ...input.l1,
      chainId: '31337',
      deployer: { ...input.l1.deployer, address: deployer.address },
      token: { address: '0x0000000000000000000000000000000000000001' },
      aztecRegistry: { address: '0x0000000000000000000000000000000000000002' },
    },
    contracts: {
      mode: 'managed',
      generation: name,
      entryPoint: { address: CANONICAL_ENTRY_POINT_V08 },
      resolverProofVerifier: { address: '0x0000000000000000000000000000000000000003' },
      registrationMin: '100',
      registrationFee: '10',
    },
    registrationOwner: { kind: 'secret', signer: { address: deployer.address, key: input.l1.deployer.key } },
    labels: { v10: { ...input.labels.v10, owner: deployer.address.toLowerCase() } },
    activeLabel: 'v10',
  });
  return spec;
}

async function graph(name: string, spec = generation(name)) {
  const resources = new Resources();
  const external: Record<string, string> = {};
  for (const key of ['token', 'aztecRegistry', 'entryPoint', 'resolverProofVerifier']) {
    external[key] = resources.add({
      declaration: { id: `external/${key}`, kind: 'external', operation: 'read', dependencies: [], inputs: key },
      observe: () => ({ state: zeroCode, complete: true, delta: key }),
    });
  }
  const context = {
    spec,
    contracts: predictEnvironment(spec).contracts,
    client,
    signer: () =>
      Promise.resolve({
        identity: { address: deployer.address.toLowerCase(), key: { reference: 'local-anvil' } },
        wallet,
        account: deployer,
      }),
  } as unknown as DesiredContext;
  const environmentBindings = await addEnvironmentContracts(resources, context, external);
  const identity = { environment: 'staging', desiredDigest: digest(spec), implementationDigest: digest('fixture') };
  const plan = savePlan({ ...identity, phase: 'converge', targets: [], nodes: await resources.observe() });
  return { context, resources, identity, plan, environmentBindings };
}

describe('managed environment generation on Anvil', () => {
  test('adopts existing identities without deploying contracts or writing registry pointers', async () => {
    const old = await graph('reuse-source');
    await applyResources(old.plan, old.resources, old.identity, () => {});
    const spec = generation('reuse-target');
    if (!('mode' in spec.contracts)) {
      throw new Error('Expected managed fixture');
    }
    spec.contracts.mode = 'mixed';
    spec.runtimeGeneration = 'isolated';
    spec.contracts.existing = {};
    for (const name of [
      'nameRegistry',
      'sipaFactory',
      'accountFactory',
      'accountMetadataRegistry',
      'namePortal',
      'sipaResolver',
      'registrationController',
    ] as const) {
      const address = old.context.contracts[name].address as Address;
      spec.contracts.existing[name] = { address, codeHash: keccak256((await client.getCode({ address }))!) };
    }
    const adopted = await graph('reuse-target', spec);
    expect(adopted.context.contracts).toEqual(old.context.contracts);
    for (const resource of adopted.resources.byId.values()) {
      expect(resource.declaration.operation).toBe('read');
      expect(resource.apply).toBeUndefined();
    }
    const nonce = await client.getTransactionCount({ address: deployer.address });
    await applyResources(adopted.plan, adopted.resources, adopted.identity, () => {});
    expect(await client.getTransactionCount({ address: deployer.address })).toBe(nonce);
    spec.contracts.existing.accountFactory!.codeHash = `0x${'00'.repeat(32)}`;
    const wrong = await graph('reuse-target', spec);
    await expect(applyResources(wrong.plan, wrong.resources, wrong.identity, () => {})).rejects.toThrow('blocked');
    expect(await client.getTransactionCount({ address: deployer.address })).toBe(nonce);
  }, 120000);

  test('deploys beside a shared registry, then applies only reviewed pointer transitions', async () => {
    const old = await graph('transition-source');
    await applyResources(old.plan, old.resources, old.identity, () => {});
    const spec = generation('transition-target');
    if (!('mode' in spec.contracts)) {
      throw new Error('Expected managed fixture');
    }
    spec.contracts.mode = 'mixed';
    spec.runtimeGeneration = 'isolated';
    spec.contracts.existing = {};
    for (const name of ['nameRegistry', 'accountFactory', 'accountMetadataRegistry', 'namePortal'] as const) {
      const address = old.context.contracts[name].address as Address;
      spec.contracts.existing[name] = { address, codeHash: keccak256((await client.getCode({ address }))!) };
    }
    const legacy = old.context.contracts.registrationController.address as Address;
    const resolver = old.context.contracts.sipaResolver.address as Address;
    spec.contracts.transitions = {
      registrationController: { address: legacy, codeHash: keccak256((await client.getCode({ address: legacy }))!) },
      sipaResolver: { address: resolver, codeHash: keccak256((await client.getCode({ address: resolver }))!) },
    };
    const next = await graph('transition-target', spec);
    await applyResources(next.plan, next.resources, next.identity, () => {});
    const registry = old.context.contracts.nameRegistry.address as Address;
    const funder = next.context.contracts.accountFactory.address;
    const label = {
      version: 'v10',
      inputs: { nameRegistry: registry },
      predicted: { addresses: { fpcFunder: funder } },
    } as unknown as ResolvedLabel;
    const allowlist = await addFunderBinding(
      next.resources,
      next.context,
      label,
      'environment/contracts/accountFactory',
      next.environmentBindings,
    );
    expect((await next.resources.byId.get(allowlist)!.observe()).complete).toBe(false);
    await next.resources.byId.get(allowlist)!.apply!();
    expect((await next.resources.byId.get(allowlist)!.observe()).complete).toBe(true);
    expect(
      (
        await client.readContract({ address: registry, abi: NameRegistryAbi, functionName: 'registrationController' })
      ).toLowerCase(),
    ).toBe(legacy);
    const plan = savePlan({ ...next.identity, phase: 'cutover', targets: [], nodes: await next.resources.observe() });
    await applyResources(plan, next.resources, next.identity, () => {});
    expect(
      (
        await client.readContract({ address: registry, abi: NameRegistryAbi, functionName: 'registrationController' })
      ).toLowerCase(),
    ).toBe(next.context.contracts.registrationController.address);
    expect(
      (
        await client.readContract({ address: registry, abi: NameRegistryAbi, functionName: 'accountMetadataRegistry' })
      ).toLowerCase(),
    ).toBe(old.context.contracts.accountMetadataRegistry.address);
    const nonce = await client.getTransactionCount({ address: deployer.address });
    await applyResources(plan, next.resources, next.identity, () => {});
    expect(await client.getTransactionCount({ address: deployer.address })).toBe(nonce);
  }, 120000);

  test('mixed prediction propagates only changed immutable dependencies', () => {
    const spec = generation('mixed-prediction');
    const before = predictEnvironment(spec);
    if (!('mode' in spec.contracts)) {
      throw new Error('Expected managed fixture');
    }
    spec.contracts.mode = 'mixed';
    spec.runtimeGeneration = 'isolated';
    spec.contracts.existing = {
      nameRegistry: { address: before.contracts.nameRegistry.address, codeHash: `0x${'11'.repeat(32)}` },
    };
    spec.contracts.generation = 'new-factory';
    const after = predictEnvironment(spec);
    expect(after.contracts.nameRegistry).toEqual(before.contracts.nameRegistry);
    expect(after.nodes.accountMetadataRegistry.immutables.NAME_REGISTRY).toBe(before.contracts.nameRegistry.address);
    expect(after.nodes.registrationController.immutables.SIPA_FACTORY).toBe(after.contracts.sipaFactory.address);
    expect(after.contracts.sipaFactory).not.toEqual(before.contracts.sipaFactory);
  });

  test('recovers the saved plan after a confirmed write, isolates accounts, and preserves old registry pointers', async () => {
    const old = await graph('old-test');
    await applyResources(old.plan, old.resources, old.identity, () => {});
    const registry = old.context.contracts.nameRegistry.address as Address;
    const pointers = () =>
      Promise.all(
        (['accountMetadataRegistry', 'resolver', 'registrationController'] as const).map(functionName =>
          client.readContract({ address: registry, abi: NameRegistryAbi, functionName }),
        ),
      );
    const before = await pointers();
    const fresh = await graph('fresh-test');
    const binding = fresh.resources.byId.get('environment/bindings/accountMetadataRegistry')!;
    const apply = binding.apply!;
    binding.apply = async () => {
      await apply();
      throw new Error('lost receipt response');
    };
    await expect(applyResources(fresh.plan, fresh.resources, fresh.identity, () => {})).rejects.toThrow(
      'lost receipt response',
    );
    binding.apply = apply;
    await applyResources(fresh.plan, fresh.resources, fresh.identity, () => {});
    const nonce = await client.getTransactionCount({ address: deployer.address });
    await applyResources(fresh.plan, fresh.resources, fresh.identity, () => {});
    expect(await client.getTransactionCount({ address: deployer.address })).toBe(nonce);
    expect(await pointers()).toEqual(before);
    const account = (context: DesiredContext) =>
      client.readContract({
        address: context.contracts.accountFactory.address as Address,
        abi: OxideAccountFactoryAbi,
        functionName: 'predictAccountAddress',
        args: [deployer.address],
      });
    expect(await account(fresh.context)).not.toBe(await account(old.context));
  }, 120000);

  test('refuses a conflicting registry pointer before sending a transaction', async () => {
    const fresh = await graph('conflict-test');
    await applyResources(fresh.plan, fresh.resources, fresh.identity, () => {});
    const hash = await wallet.writeContract({
      account: deployer,
      chain: foundry,
      address: fresh.context.contracts.nameRegistry.address as Address,
      abi: NameRegistryAbi,
      functionName: 'updateResolver',
      args: [deployer.address],
    });
    await client.waitForTransactionReceipt({ hash });
    const nonce = await client.getTransactionCount({ address: deployer.address });
    await expect(applyResources(fresh.plan, fresh.resources, fresh.identity, () => {})).rejects.toThrow('blocked');
    expect(await client.getTransactionCount({ address: deployer.address })).toBe(nonce);
  }, 120000);
  test('plans an absent registry, then allowlists its funder and publishes its first resolver record', async () => {
    const fresh = await graph('bindings-test');
    fresh.context.secret = ref =>
      Promise.resolve(
        new ResolvedSecret(
          { service: ref.service, name: ref.name, version: 'local' },
          '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
        ),
      );
    const funder = fresh.context.contracts.accountFactory.address as Address;
    const label = {
      version: 'v10',
      inputs: { nameRegistry: fresh.context.contracts.nameRegistry.address },
      predicted: { addresses: { fpcFunder: funder, portal: funder } },
    } as unknown as ResolvedLabel;
    const allowlist = await addFunderBinding(
      fresh.resources,
      fresh.context,
      label,
      'environment/contracts/accountFactory',
      fresh.environmentBindings,
    );
    const l2 = {
      accounts: new Map([['resolver', { address: { toString: () => `0x${'00'.repeat(31)}01` } }]]),
    } as unknown as Awaited<ReturnType<typeof addL2Resources>>;
    const cutover = await addCutover(fresh.resources, fresh.context, label, l2, [allowlist]);
    const plan = savePlan({
      ...fresh.identity,
      phase: 'converge',
      targets: [],
      nodes: await fresh.resources.observe(),
    });
    await applyResources(plan, fresh.resources, fresh.identity, () => {});
    expect((await fresh.resources.byId.get(allowlist)!.observe()).complete).toBe(true);
    expect((await fresh.resources.byId.get(cutover)!.observe()).complete).toBe(false);
    const cutoverPlan = savePlan({
      ...fresh.identity,
      phase: 'cutover',
      targets: [cutover],
      nodes: await fresh.resources.observe(),
    });
    await applyResources(cutoverPlan, fresh.resources, fresh.identity, () => {});
    const record = await readResolverOperator(
      client,
      fresh.context.contracts.accountMetadataRegistry.address as Address,
      deployer.address,
    );
    expect(record.oxidePortal.toLowerCase()).toBe(funder);
    expect(record.l2Address).toBe(`0x${'00'.repeat(31)}01`);
    expect((await fresh.resources.byId.get(cutover)!.observe()).complete).toBe(true);
  }, 120000);

  test('an external registration owner makes the funder binding a read that blocks until the owner allowlists the funder', async () => {
    const spec = generation('external-owner');
    spec.registrationOwner = { kind: 'external', address: deployer.address.toLowerCase() };
    const fresh = await graph('external-owner', spec);
    await applyResources(fresh.plan, fresh.resources, fresh.identity, () => {});
    const funder = fresh.context.contracts.accountFactory.address as Address;
    const label = {
      version: 'v10',
      inputs: { nameRegistry: fresh.context.contracts.nameRegistry.address },
      predicted: { addresses: { fpcFunder: funder, portal: funder } },
    } as unknown as ResolvedLabel;
    const id = await addFunderBinding(
      fresh.resources,
      fresh.context,
      label,
      'environment/contracts/accountFactory',
      fresh.environmentBindings,
    );
    const binding = fresh.resources.byId.get(id)!;
    expect(binding.declaration.operation).toBe('read');
    expect(binding.apply).toBeUndefined();
    expect(binding.declaration.inputs).toEqual({
      controller: fresh.context.contracts.registrationController.address,
      funder,
      signer: { kind: 'external', address: deployer.address.toLowerCase() },
    });
    const absent = await binding.observe();
    expect(absent.complete).toBe(false);
    expect(absent.blocked).toContain(`addBeneficiary(${funder})`);
    expect(absent.blocked).toContain(deployer.address.toLowerCase());
    const plan = savePlan({
      ...fresh.identity,
      phase: 'converge',
      targets: [id],
      nodes: await fresh.resources.observe(),
    });
    expect(() => assertApplicable(plan)).toThrow('addBeneficiary');
    await addBeneficiary(wallet, client, fresh.context.contracts.registrationController.address as Address, funder);
    const present = await binding.observe();
    expect(present.complete).toBe(true);
    expect(present.blocked).toBeUndefined();
  }, 120000);
});
