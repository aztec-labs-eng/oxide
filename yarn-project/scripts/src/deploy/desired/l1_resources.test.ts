import { describe, expect, it } from '@jest/globals';
import type { PublicClient } from 'viem';

import { TUPLE_DEFAULTS, TUPLE_NODES, type TupleInputs, type TupleNode, predictTuple } from '../steps/l1_tuple.js';
import { addL1Resources } from './l1_resources.js';
import { type PlannedNode, digest, savePlan } from './plan.js';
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
  priceFeed: A(0x694a),
  registry: A(0xa0bf),
  rollup: A(0x1234),
  rollupVersion: 1821665230n,
  nameRegistry: A(0x7777),
  sipaFactory: A(0x8888),
  fpcBeneficiary: `0x${'ab'.repeat(32)}`,
  fpcFundingCut: 10n ** 17n,
  rate: TUPLE_DEFAULTS.rate,
  globalLimit: TUPLE_DEFAULTS.globalLimit,
  depositConfig: TUPLE_DEFAULTS.depositConfig,
  pricing: {
    withdrawalSubsidyStartPriceWei: 1n,
    refundSubsidyStartPriceWei: 2n,
    maxSubsidyPerWithdrawal: 3n,
    maxSubsidyPerRefund: 4n,
    subsidyPerProverClaim: 5n,
  },
};

describe('addL1Resources', () => {
  it('declares a label tuple that a saved plan accepts', () => {
    const resources = new Resources();
    resources.add({
      declaration: { id: 'external/sipaFactory', kind: 'external', operation: 'read', dependencies: [], inputs: {} },
      observe: () => ({ state: null, complete: true, delta: null }),
    });
    addL1Resources(resources, {
      inputs: INPUTS,
      predicted: predictTuple(INPUTS),
      network: { inbox: A(1), outbox: A(2), feeAsset: A(3), feeAssetPortal: A(4), tokenDecimals: 18 },
      client: {} as PublicClient,
      signer: { address: INPUTS.owner },
      clients: () => Promise.reject(new Error('unused')),
      externalDependencies: Object.fromEntries(TUPLE_NODES.map(node => [node, []])) as unknown as Record<
        TupleNode,
        string[]
      >,
      sipaFactoryId: 'external/sipaFactory',
    });
    const nodes: PlannedNode[] = [...resources.byId.values()].map(resource => ({
      resource: resource.declaration,
      baseline: { state: null, complete: false, delta: null },
    }));
    expect(() =>
      savePlan({
        environment: 'staging',
        desiredDigest: digest('desired'),
        implementationDigest: digest('implementation'),
        nodes,
        targets: [],
      }),
    ).not.toThrow();
    expect(nodes.map(node => node.resource.id)).toContain(
      'labels/v10/bindings/withdrawalSubsidy.setFlowPricing.Withdrawal',
    );
  });
});
