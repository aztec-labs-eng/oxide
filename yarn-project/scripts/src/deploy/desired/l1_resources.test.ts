import { describe, expect, it } from '@jest/globals';
import { type PublicClient, zeroAddress } from 'viem';

import { addL1Resources } from './l1_resources.js';
import { TUPLE_NODES, type TupleInputs, type TupleNode, predictTuple } from './l1_tuple.js';
import { type PlannedNode, assertPlanFresh, digest, savePlan } from './plan.js';
import { Resources } from './resources.js';

const A = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const INPUTS: TupleInputs = {
  deploymentEnv: 'staging',
  version: 'v10',
  chainId: '11155111',
  owner: A(0xf39f),
  token: A(0x6b9e),
  certManager: A(0x5a6b),
  nitroValidator: A(0x3edb),
  teeRegistry: A(0x7e9),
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
const IDENTITY = {
  environment: 'staging',
  desiredDigest: digest('desired'),
  implementationDigest: digest('implementation'),
};

function tuple(client: PublicClient): Resources {
  const resources = new Resources();
  resources.add({
    declaration: { id: 'external/sipaFactory', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
    observe: () => ({ state: null, complete: true, delta: null }),
  });
  addL1Resources(resources, {
    inputs: INPUTS,
    predicted: PREDICTED,
    network: { inbox: A(1), outbox: A(2), feeAsset: A(3), feeAssetPortal: A(4), tokenDecimals: 18 },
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
