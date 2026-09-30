/**
 * The label fragment against the deploy pipeline's own expectations. The pipeline merges each bound node's `checks`
 * over `tupleImmutables`, and verifies the merged values on chain. These tests build the tuple a Sky label resolves
 * to, merge the fragment over it, and compare the result with the immutables the Sky layer builds its contracts
 * with, so a getter that the pipeline adds or changes and that the fragment does not cover fails here first.
 */
import { type RollupImmutables, tupleImmutables } from '@oxide/scripts/deploy/desired/l1_resources.js';
import { type TupleInputs, predictTuple } from '@oxide/scripts/deploy/desired/l1_tuple.js';

import { describe, expect, it } from '@jest/globals';
import type { Address, Hex } from 'viem';

import { skyLabelFragment } from './sky_label.js';
import type { SkyLabelNode } from './sky_label.js';
import { MAINNET_SKY_ADDRESSES, predictSkyLayer, skyLayerReadback } from './sky_layer.js';
import type { SkyLayerEnvironment, SkyLayerInputs, SkyLayerMap, SkyLayerSnapshot } from './sky_layer.js';

const FPC_BENEFICIARY = `0x${'c3'.repeat(32)}` as Hex;
const FEE_ASSET = '0xc1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1' as Address;
const FEE_JUICE_PORTAL = '0xc2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2' as Address;
const PRICE_FEED = '0x6666666666666666666666666666666666666666' as Address;

const LAYER: Omit<SkyLayerInputs, 'chainId' | 'dai' | 'verifiers'> = {
  daiPortal: '0xd0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0',
  fpcFunder: '0x2222222222222222222222222222222222222222',
  rate: 500_000_000_000_000_000n,
  globalLimit: 45_000_000_000_000_000_000_000n,
  owner: '0x3333333333333333333333333333333333333333',
  registry: '0x4444444444444444444444444444444444444444',
  rollup: '0xb1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1',
  rollupVersion: 7n,
  certManager: '0x7777777777777777777777777777777777777777',
  nitroValidator: '0x8888888888888888888888888888888888888888',
  priceFeed: PRICE_FEED,
  saltNamespace: 'staging/sky-1',
};

const NETWORK: RollupImmutables = {
  inbox: '0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2',
  outbox: '0xb3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3b3',
  feeAsset: FEE_ASSET,
  feeAssetPortal: FEE_JUICE_PORTAL,
  tokenDecimals: 18,
};

/** The label a Sky release resolves to when the operator follows the notes. Its token is the portal's sUSDS. */
function labelInputs(chainId: bigint, token: Address, overrides: Partial<TupleInputs> = {}): TupleInputs {
  return {
    deploymentEnv: 'staging',
    version: 'sky1',
    chainId: String(chainId),
    owner: LAYER.owner,
    token,
    certManager: LAYER.certManager,
    nitroValidator: LAYER.nitroValidator,
    priceFeed: PRICE_FEED,
    registry: LAYER.registry,
    rollup: LAYER.rollup,
    rollupVersion: LAYER.rollupVersion,
    nameRegistry: '0x9191919191919191919191919191919191919191',
    sipaFactory: '0x9292929292929292929292929292929292929292',
    fpcBeneficiary: FPC_BENEFICIARY,
    fpcFundingCut: 0n,
    rate: LAYER.rate,
    globalLimit: LAYER.globalLimit,
    depositConfig: { approximateMinProfit: 1n, max: 2n, minFee: 3n, minCreditedAmount: 4n, overheadGas: 5n },
    pricing: {
      withdrawalSubsidyStartPriceWei: 1n,
      refundSubsidyStartPriceWei: 2n,
      maxSubsidyPerWithdrawal: 3n,
      maxSubsidyPerRefund: 4n,
      subsidyPerProverClaim: 5n,
    },
    ...overrides,
  };
}

/**
 * A Sky layer built against the pipeline's refund verifiers, as the runbook has the operator do, and the facts the
 * layer reads from the environment. The funder's immutables are those of the DAI deployment's funder.
 */
function skyRelease(chainId: bigint) {
  const dai = chainId === 1n ? MAINNET_SKY_ADDRESSES.dai : ('0xd1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1d1' as Address);
  const verifiers = predictTuple(labelInputs(chainId, dai)).addresses;
  const prediction = predictSkyLayer({
    ...LAYER,
    chainId,
    dai,
    verifiers: {
      frozenNotes: verifiers.frozenNotes,
      frozenDeposit: verifiers.frozenDeposit,
      unprocessedDeposit: verifiers.unprocessedDeposit,
    },
  });
  const funderChecks: Record<string, string> = {
    FEE_ASSET,
    FEE_JUICE_PORTAL,
    L2_BENEFICIARY: FPC_BENEFICIARY,
    ...(chainId === 1n ? { ETH_USD_FEED: PRICE_FEED } : { TESTNET_TOKEN: dai }),
  };
  const environment: SkyLayerEnvironment = {
    rollup: LAYER.rollup,
    fpcFunder: { codeHash: `0x${'cd'.repeat(32)}` as Hex },
  };
  const codeHashes = Object.fromEntries(
    prediction.nodes.map((node, index) => [node, `0x${(index + 1).toString(16).padStart(64, 'e')}`]),
  ) as SkyLayerMap<Hex>;
  const snapshot: SkyLayerSnapshot = { prediction, codeHashes, environment };
  const readback = skyLayerReadback(prediction);
  const a = prediction.addresses;
  const onChain: Record<SkyLabelNode, Record<string, string>> = {
    portal: { ...readback.sUsdsPortal, INBOX: NETWORK.inbox, OUTBOX: NETWORK.outbox, ROLLUP: LAYER.rollup },
    plainWithdrawalExecutor: { PORTAL: a.sUsdsPortal, ASSET: dai },
    withdrawalSubsidy: { EXECUTOR: a.skyWithdrawalExecutor, TOKEN: dai, TOKEN_DECIMALS: '18', PRICE_FEED },
    fpcFunder: funderChecks,
  };
  return { snapshot, onChain, sUsds: prediction.route.sUsds };
}

/** The values the pipeline verifies for each bound node: its own expectations, with the fragment's checks on top. */
function merged(snapshot: SkyLayerSnapshot, label: TupleInputs): Record<SkyLabelNode, Record<string, string>> {
  const fragment = skyLabelFragment(snapshot).existing;
  const predicted = predictTuple(label, {
    portal: fragment.portal.address as Address,
    plainWithdrawalExecutor: fragment.plainWithdrawalExecutor.address as Address,
    withdrawalSubsidy: fragment.withdrawalSubsidy.address as Address,
    fpcFunder: fragment.fpcFunder.address as Address,
  });
  const expected = tupleImmutables(label, predicted, NETWORK);
  return Object.fromEntries(
    (Object.keys(fragment) as SkyLabelNode[]).map(node => [node, { ...expected[node], ...fragment[node].checks }]),
  ) as Record<SkyLabelNode, Record<string, string>>;
}

/** The getters of each node whose verified value is not what the chain holds. */
function mismatches(verified: Record<SkyLabelNode, Record<string, string>>, onChain: typeof verified): string[] {
  return (Object.keys(verified) as SkyLabelNode[]).flatMap(node =>
    Object.entries(verified[node])
      .filter(([name, value]) => onChain[node][name]?.toLowerCase() !== value.toLowerCase())
      .map(([name]) => `${node}.${name}`),
  );
}

describe.each([
  ['mainnet', 1n],
  ['a test chain', 11155111n],
])('the Sky label fragment through the pipeline on %s', (_name, chainId) => {
  const { snapshot, onChain, sUsds } = skyRelease(chainId);

  it('verifies every bound contract against the values the layer built it with', () => {
    const verified = merged(snapshot, labelInputs(chainId, sUsds));
    expect(mismatches(verified, onChain)).toEqual([]);
    for (const node of Object.keys(verified) as SkyLabelNode[]) {
      expect(Object.keys(verified[node]).sort()).toEqual(Object.keys(onChain[node]).sort());
    }
  });

  it('blocks a label whose caps, cut, rollup version or FPC beneficiary does not match the layer', () => {
    const label = labelInputs(chainId, sUsds, {
      rate: LAYER.rate + 1n,
      globalLimit: LAYER.globalLimit + 1n,
      fpcFundingCut: 1n,
      rollupVersion: LAYER.rollupVersion + 1n,
      fpcBeneficiary: `0x${'c4'.repeat(32)}`,
    });
    expect(mismatches(merged(snapshot, label), onChain)).toEqual(
      expect.arrayContaining([
        'portal.RATE',
        'portal.GLOBAL_LIMIT',
        'portal.FPC_FUNDING_CUT',
        'portal.ROLLUP_VERSION',
        'fpcFunder.L2_BENEFICIARY',
      ]),
    );
  });
});
