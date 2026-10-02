import { describe, expect, it } from '@jest/globals';
import { type Hex, type PublicClient, keccak256, zeroAddress } from 'viem';
import type { z } from 'zod';

import { readDefiNetwork } from './defi_network.js';
import { type RollupImmutables, addL1Resources, tupleImmutables } from './l1_resources.js';
import { TUPLE_NODES, type TupleInputs, type TupleNode, predictTuple } from './l1_tuple.js';
import { type PlannedNode, assertPlanFresh, digest, savePlan } from './plan.js';
import { Resources } from './resources.js';
import type { ExistingTupleContractSchema } from './spec.js';

const A = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const INPUTS: TupleInputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '11155111',
  owner: A(0xf39f),
  token: A(0x6b9e),
  certManager: A(0x5a6b),
  nitroValidator: A(0x3edb),
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: 1821665230n,
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
  fpcBeneficiary: `0x${'ab'.repeat(32)}`,
  fpcFundingCut: 10n ** 17n,
  rate: (50_000n * 10n ** 18n) / 86_400n,
  globalLimit: 50_000n * 10n ** 18n,
  depositConfig: {
    approximateMinProfit: 10n ** 17n,
    max: 12n * 10n ** 18n,
    minFee: 25n * 10n ** 16n,
    minCreditedAmount: 0n,
    overheadGas: 0n,
  },
  pricing: {
    withdrawalSubsidyStartPriceWei: 1n,
    refundSubsidyStartPriceWei: 2n,
    maxSubsidyPerWithdrawal: 3n,
    maxSubsidyPerRefund: 4n,
    subsidyPerProverClaim: 5n,
  },
};

const PREDICTED = predictTuple(INPUTS);
const NETWORK: RollupImmutables = {
  inbox: A(1),
  outbox: A(2),
  feeAsset: A(3),
  feeAssetPortal: A(4),
  tokenDecimals: 18,
};
const IDENTITY = {
  environment: 'staging',
  desiredDigest: digest('desired'),
  implementationDigest: digest('implementation'),
};

type Existing = Partial<Record<TupleNode, z.infer<typeof ExistingTupleContractSchema>>>;

/** The prediction of a tuple that adopts the `existing` contracts at their own addresses. */
function predictedWith(existing?: Existing) {
  return existing
    ? predictTuple(
        INPUTS,
        Object.fromEntries(Object.entries(existing).map(([node, contract]) => [node, contract.address])),
      )
    : PREDICTED;
}

function tuple(client: PublicClient, existing?: Existing): Resources {
  const resources = new Resources();
  resources.add({
    declaration: { id: 'external/sipaFactory', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({ state: null, complete: true, delta: null }),
  });
  addL1Resources(resources, {
    ...(existing ? { existing } : {}),
    inputs: INPUTS,
    predicted: predictedWith(existing),
    network: NETWORK,
    client,
    signer: { address: INPUTS.owner },
    clients: () => Promise.reject(new Error('unused')),
    externalDependencies: Object.fromEntries(TUPLE_NODES.map(node => [node, []])) as unknown as Record<
      TupleNode,
      string[]
    >,
    sipaFactoryId: 'external/sipaFactory',
  });
  return resources;
}

describe('addL1Resources', () => {
  it('declares a label tuple that a saved plan accepts', () => {
    const resources = tuple({} as PublicClient);
    const nodes: PlannedNode[] = [...resources.byId.values()].map(resource => ({
      resource: resource.declaration,
      baseline: { state: null, complete: false, delta: null },
    }));
    expect(() => savePlan({ ...IDENTITY, nodes, targets: [] })).not.toThrow();
    expect(nodes.map(node => node.resource.id)).toContain(
      'labels/v10/bindings/withdrawalSubsidy.setFlowPricing.Withdrawal',
    );
  });

  it('accepts the settings a subsidy holds when the same apply created it', async () => {
    const deployed = new Set<string>([INPUTS.sipaFactory.toLowerCase()]);
    const has = (address: string) => deployed.has(address.toLowerCase());
    const client = {
      getCode: ({ address }: { address: string }) => Promise.resolve(has(address) ? '0x01' : '0x'),
      readContract: ({ functionName }: { functionName: string }) =>
        Promise.resolve(
          {
            owner: INPUTS.owner,
            implementationFor: zeroAddress,
            $depositConfig: [0n, 0n, 0n, 0n, 0n],
            $flowPricing: [0n, 0n],
            $subsidyPerProverClaim: 0n,
          }[functionName],
        ),
    } as unknown as PublicClient;
    const resources = tuple(client);
    for (const resource of resources.byId.values()) {
      const [kind, node] = resource.declaration.id.split('/');
      if (kind === 'l1' && node in PREDICTED.addresses) {
        const address = PREDICTED.addresses[node as TupleNode];
        resource.observe = () => ({ state: has(address) ? 'code' : null, complete: has(address), delta: null });
      }
    }
    const before = savePlan({ ...IDENTITY, nodes: await resources.observe(), targets: [] });
    for (const node of ['depositSubsidy', 'withdrawalSubsidy', 'proverSubsidy'] as const) {
      deployed.add(PREDICTED.addresses[node].toLowerCase());
    }
    const after = savePlan({ ...IDENTITY, nodes: await resources.observe(), targets: [] });
    expect(() => assertPlanFresh(before, after)).not.toThrow();
  });
});

describe('an existing node with caller-supplied checks', () => {
  const CODE: Hex = '0xfe';
  const CODE_HASH = keccak256(CODE);
  const ADOPTED = A(0xc0de);

  function client(values: Record<string, string>) {
    const asked: string[] = [];
    const publicClient = {
      getCode: () => Promise.resolve(CODE),
      readContract: ({ functionName }: { functionName: string }) => {
        asked.push(functionName);
        return Promise.resolve(values[functionName] ?? A(0));
      },
    } as unknown as PublicClient;
    return { publicClient, asked };
  }

  function adoptedProverSubsidy(checks?: Record<string, string>, onChain: Record<string, string> = {}) {
    const existing: Existing = {
      proverSubsidy: { address: ADOPTED, codeHash: CODE_HASH, ...(checks ? { checks } : {}) },
    };
    const predicted = predictedWith(existing);
    const { publicClient, asked } = client({
      PORTAL: predicted.addresses.portal,
      TOKEN: INPUTS.token,
      OWNER: ADOPTED,
      ...onChain,
    });
    const resource = tuple(publicClient, existing).byId.get(`l1/proverSubsidy/${ADOPTED}`)!;
    return { resource, asked, tuple: tupleImmutables(INPUTS, predicted, NETWORK).proverSubsidy };
  }

  it('overrides the tuple expectation for each getter it names and keeps the others', async () => {
    const checks = { TOKEN: ADOPTED, OWNER: ADOPTED };
    const { resource, asked, tuple } = adoptedProverSubsidy(checks, { TOKEN: ADOPTED });
    const expected = { PORTAL: tuple.PORTAL, TOKEN: ADOPTED, OWNER: ADOPTED };
    expect((resource.declaration.inputs as { immutables: unknown }).immutables).toEqual(expected);
    const observation = await resource.observe();
    expect(asked).toEqual(['PORTAL', 'TOKEN', 'OWNER']);
    expect(observation.state).toEqual({
      codeHash: CODE_HASH,
      immutables: Object.fromEntries(Object.entries(expected).map(([k, v]) => [k, v.toLowerCase()])),
    });
    expect(observation.complete).toBe(true);
    expect(tuple.TOKEN).not.toBe(ADOPTED);
  });

  it('still refuses a getter the checks do not name when it differs from the tuple', async () => {
    const { resource } = adoptedProverSubsidy({ TOKEN: ADOPTED }, { TOKEN: ADOPTED, PORTAL: A(0xdead) });
    const observation = await resource.observe();
    expect(observation.complete).toBe(false);
    expect(observation.blocked).toBe(`Contract ${ADOPTED} differs at PORTAL.`);
  });

  it('keeps the tuple expectations when it supplies none', async () => {
    const { resource, asked, tuple } = adoptedProverSubsidy();
    expect((resource.declaration.inputs as { immutables: unknown }).immutables).toEqual(tuple);
    await resource.observe();
    expect(asked).toEqual(['PORTAL', 'TOKEN']);
  });
});

describe('tupleImmutables', () => {
  it('expects the testnet FPC funder and no 3pool when the env has no DeFi network', () => {
    const immutables = tupleImmutables(INPUTS, PREDICTED, NETWORK);
    expect(immutables.fpcFunder.TESTNET_TOKEN).toBe(INPUTS.token);
    expect(immutables.fpcFunder.THREE_POOL).toBeUndefined();
    expect(immutables.depositSIPAImplementation.THREE_POOL).toBe(zeroAddress);
    expect(immutables.registrationSIPAImplementation.THREE_POOL).toBe(zeroAddress);
    expect(immutables.updateMetadataSIPAImplementation.THREE_POOL).toBe(zeroAddress);
    expect(immutables.depositSubsidy.THREE_POOL).toBe(zeroAddress);
  });

  it('expects the route and the 3pool of the DeFi network', () => {
    const mainnet = readDefiNetwork('mainnet');
    const inputs: TupleInputs = { ...INPUTS, token: mainnet.tokens.dai, priceFeed: mainnet.ethUsdFeed, defi: mainnet };
    const immutables = tupleImmutables(inputs, predictTuple(inputs), NETWORK);
    expect(immutables.fpcFunder).toEqual(
      expect.objectContaining({
        ETH_USD_FEED: mainnet.ethUsdFeed,
        THREE_POOL: mainnet.curve.threePool,
        UNISWAP_UNIVERSAL_ROUTER: mainnet.uniswap.universalRouter,
        WETH: mainnet.tokens.weth,
        USDC_WETH_POOL_FEE: '500',
        FEE_ASSET_ETH_POOL_FEE: '500',
        FEE_ASSET_ETH_POOL_TICK_SPACING: '10',
        FEE_ASSET_ETH_POOL_HOOKS: mainnet.uniswap.v4.ethFeeAssetPool.hooks,
      }),
    );
    expect(immutables.fpcFunder.TESTNET_TOKEN).toBeUndefined();
    expect(immutables.depositSIPAImplementation.THREE_POOL).toBe(mainnet.curve.threePool);
    expect(immutables.depositSubsidy.THREE_POOL).toBe(mainnet.curve.threePool);
  });
});
