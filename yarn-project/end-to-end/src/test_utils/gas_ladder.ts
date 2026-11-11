import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import { TestERC20Abi } from '@oxide/l1-contracts';
import type { PendingL1Operation } from '@oxide/oxide-relayer';

import { expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { type Address, type Hex, parseGwei } from 'viem';

import { type L1BaseFeeStep, RELAYER_QUIET_PRIORITY_FEE_PER_GAS, holdL1BaseFee, setEthUsdPrice } from './l1/gas.js';
import { feedAnswer } from './l1/price_feed_stub.js';
import {
  MAX_FEE_HEADROOM_BPS,
  type RelayerTransaction,
  expectRelayerTransactionPaysItsGas,
  readRelayerTransaction,
} from './l1/relayer_transaction.js';
import type { RelayerDecision } from './relayer_harness.js';
import type { RollupSetup } from './rollup/rollup_setup.js';

/**
 * The gas ladder: the L1 conditions under which the relayer must still execute a user's operation when its subsidy is
 * sufficient (a funded pot whose cap does not bind). The relayer runs at the production floor, so a rung where it
 * executes is one where a profitable relayer exists.
 *
 * The rungs cover the relayer profitability doc of 29 September 2026: a mainnet base fee of 1.3 to 2.4 gwei, and its
 * 5 gwei target. A quiet rung below the range of the deposit and withdrawal subsidies shows what the user's share alone
 * must cover. `rise` and `fall` move the base fee one EIP-1559 step (12.5%) between the relayer's quote and the
 * relayer transaction's block: a rise raises the gas the relayer pays, and a fall lowers the subsidy the transaction
 * earns.
 */
export interface GasRung {
  name: string;
  baseFeeWei: bigint;
  step: L1BaseFeeStep;
  /**
   * The rung is below the range of the withdrawal subsidy, so it pays nothing and the user's share alone has to clear
   * the floor. At 0.02 gwei the withdrawal subsidy prices at most 0.02 + 0.1 gwei, below its 0.13 gwei start price.
   */
  belowSubsidyRange?: boolean;
  /** The ETH/USD price of the rung, in whole dollars. It is {@link LADDER_ETH_USD} when not set. */
  ethUsd?: bigint;
}

export const GAS_LADDER: GasRung[] = [
  { name: '0.02 gwei', baseFeeWei: parseGwei('0.02'), step: 'hold', belowSubsidyRange: true },
  { name: '1 gwei', baseFeeWei: parseGwei('1'), step: 'hold' },
  { name: '2 gwei', baseFeeWei: parseGwei('2'), step: 'hold' },
  { name: '5 gwei', baseFeeWei: parseGwei('5'), step: 'hold' },
  { name: '5 gwei, rising a step each block', baseFeeWei: parseGwei('5'), step: 'rise' },
  { name: '5 gwei, falling a step each block', baseFeeWei: parseGwei('5'), step: 'fall' },
];

/**
 * The target corner of the subsidy check (`l1-contracts/subsidy-check/flows.py`): a 5 gwei base fee and ETH at $5,000.
 * The check tests each flow there with a 1 token-wei margin, at the gas bounds of its gas row. A written argument and
 * the sampled quote property tests extend that to every lower gas price and ETH price.
 */
export const CORNER_RUNG: GasRung = {
  name: 'the target corner (5 gwei, ETH $5,000)',
  baseFeeWei: parseGwei('5'),
  step: 'hold',
  ethUsd: 5_000n,
};

/** Reads the JSON file at `path`, relative to the repository root. */
export function readRootJson(path: string) {
  return JSON.parse(readFileSync(new URL(`../../../../${path}`, import.meta.url), 'utf8'));
}

/** A gas row of the subsidy check (`l1-contracts/subsidy-check/gas.json`), for one execution variant. */
export interface GasRow {
  /** An upper bound on the `gasToCover` that the relayer sends. */
  coverGas: number;
  /** An upper bound on `gasToCover` less the gas that the subsidy prices. */
  unpricedGas: number;
}
export const GAS_ROWS: Record<string, GasRow> = readRootJson('l1-contracts/subsidy-check/gas.json').rows;

/** The ETH/USD price, in whole dollars, of a rung that does not set its own: mainnet's on 29 September 2026. */
export const LADDER_ETH_USD = 2_741n;

/** The ETH/USD price of `rung`, in whole dollars. */
export function rungEthUsd(rung: GasRung): bigint {
  return rung.ethUsd ?? LADDER_ETH_USD;
}

/**
 * The ETH/USD price that defers every operation between rungs. At this price the relayer's floor is far above any
 * payout a capped subsidy can reach, even with no base fee. Only the relayer and the Oxide subsidies read the feed, so
 * the sequencer and the prover see no change.
 */
const GATE_ETH_USD = 1_000_000_000n;

/** More than any one rung's subsidy. Each rung checks the pot still holds it, so the pot never binds. */
export const RUNG_SUBSIDY_BOUND = 100n * 10n ** 18n;

/** Defers every operation the relayer could execute, until the next rung lifts the gate. */
export async function closeGate(rollupSetup: RollupSetup): Promise<void> {
  await setEthUsdPrice(rollupSetup, feedAnswer(GATE_ETH_USD));
}

/**
 * Runs `rung` for an operation that the gate defers: pins the base fee, lifts the gate to the rung's ETH/USD price, and
 * returns what the relayer decides in the evaluations it writes after that. The base fee stays pinned until the
 * decision, so the relayer transaction lands at the rung. The caller closes the gate again after the rung.
 */
export async function decideAtRung(
  rollupSetup: RollupSetup,
  relayer: Pick<LadderRelayer, 'waitForDecision'>,
  operationId: Hex,
  rung: GasRung,
): Promise<{ decision: RelayerDecision; baseFeeWei: bigint }> {
  const stopHolding = await holdL1BaseFee(rollupSetup, rung.baseFeeWei, { step: rung.step });
  try {
    await setEthUsdPrice(rollupSetup, feedAnswer(rungEthUsd(rung)));
    const decision = await relayer.waitForDecision(operationId, { after: Date.now() });
    const { baseFeePerGas } = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlock();
    return { decision, baseFeeWei: baseFeePerGas! };
  } finally {
    await stopHolding();
  }
}

/** The production relayer that a ladder runs against. */
export interface LadderRelayer {
  /** The relayer key's address, which receives the payouts. */
  relayer: EthAddress;
  executor: EthAddress;
  store: { getPendingL1Operation(operationId: Hex): Promise<PendingL1Operation | undefined> };
  waitForDecision(operationId: Hex, options: { after: number }): Promise<RelayerDecision>;
}

/** An operation that a flow prepared: the relayer stores it, it is ready, and the gate defers it. */
export interface PreparedOperation {
  operationId: Hex;
  /** The relayer transaction, once the relayer executed the operation. */
  relayerTransactionHash(): Promise<Hex>;
}

/** One kind of operation that a ladder runs at each rung: how to prepare it, and what bounds its subsidy. */
export interface LadderFlow {
  name: string;
  /** The payout token. */
  token: Address;
  /** What the user pays the relayer through the executor: a tip or a sweep fee. */
  share: bigint;
  /** The subsidy that pays into the executor. */
  subsidy: EthAddress;
  /** What the subsidy's pot holds. */
  potBalance(): Promise<bigint>;
  /** Prepares one operation. It returns after the relayer stores the operation and the operation is ready. */
  prepare(): Promise<PreparedOperation>;
  /** Expects the subsidy to have paid no more in `relayerTx` than this flow's pricing allows. */
  expectSubsidyBound(relayerTx: RelayerTransaction, ethUsdAnswer: bigint): Promise<void> | void;
}

/** What a ladder's relayer transaction must show beyond its payout. */
interface LadderExpectation {
  step: L1BaseFeeStep;
  /** Whether the subsidy pays a share. It pays none below its range. */
  subsidy: 'pays' | 'none';
  /** The ETH/USD price of the rung, in whole dollars. It is {@link LADDER_ETH_USD} when not set. */
  ethUsd?: bigint;
}

/**
 * Runs `rung` for one operation of `flow` and expects a profitable relayer transaction (see
 * {@link expectLadderRelayerTransaction}).
 */
export async function executeAtRung(
  rollupSetup: RollupSetup,
  relayer: LadderRelayer,
  flow: LadderFlow,
  rung: GasRung,
): Promise<RelayerTransaction> {
  const { operationId, relayerTransactionHash } = await flow.prepare();
  expect(await flow.potBalance()).toBeGreaterThan(RUNG_SUBSIDY_BOUND);

  const { decision, baseFeeWei } = await decideAtRung(rollupSetup, relayer, operationId, rung);
  getLogger().info(`${flow.name} at ${rung.name}: the relayer decided ${decision} at a base fee of ${baseFeeWei} wei`);
  expect(decision).toBe('executed');

  const relayerTx = await readRelayerTransaction(
    rollupSetup.context.deployL1ContractsValues.l1Client,
    await relayerTransactionHash(),
    {
      token: flow.token,
      executor: relayer.executor,
      relayer: relayer.relayer,
      subsidy: flow.subsidy,
    },
  );
  await expectLadderRelayerTransaction(relayer, flow, relayerTx, {
    step: rung.step,
    subsidy: rung.belowSubsidyRange ? 'none' : 'pays',
    ethUsd: rungEthUsd(rung),
  });
  return relayerTx;
}

/**
 * Runs a funding recovery for one operation of `flow` at the held base fee of `rung`: with an empty pot the relayer
 * defers the operation without spending an attempt or a transaction, and once the pot is funded again it executes the
 * operation with a subsidy share. The base fee and the ETH/USD price stay the same from the empty pot to the relayer
 * transaction, so only the funding changes.
 */
export async function executeAfterRefill(
  rollupSetup: RollupSetup,
  relayer: LadderRelayer,
  flow: LadderFlow,
  rung: GasRung,
  {
    emptyPot,
    refillPot,
  }: {
    emptyPot(): Promise<void>;
    /** Funds the pot while the base fee is pinned, so its tx pays `PINNED_BASE_FEE_TX_FEES` (`l1/gas.ts`). */
    refillPot(): Promise<void>;
  },
): Promise<RelayerTransaction> {
  const { l1Client } = rollupSetup.context.deployL1ContractsValues;
  const { operationId, relayerTransactionHash } = await flow.prepare();
  const relayerAddress = relayer.relayer.toString() as Address;
  const balanceOf = (owner: Address) =>
    l1Client.readContract({ address: flow.token, abi: TestERC20Abi, functionName: 'balanceOf', args: [owner] });

  await emptyPot();
  expect(await flow.potBalance()).toBe(0n);
  const stopHolding = await holdL1BaseFee(rollupSetup, rung.baseFeeWei, { step: 'hold' });
  try {
    const before = {
      balance: await balanceOf(relayerAddress),
      nonce: await l1Client.getTransactionCount({ address: relayerAddress }),
    };
    await setEthUsdPrice(rollupSetup, feedAnswer(rungEthUsd(rung)));
    expect(await relayer.waitForDecision(operationId, { after: Date.now() })).toBe('unprofitable');
    expect(await relayer.store.getPendingL1Operation(operationId)).toMatchObject({
      status: 'pending',
      lastReason: 'unprofitable',
      attempts: 0,
    });
    expect({
      balance: await balanceOf(relayerAddress),
      nonce: await l1Client.getTransactionCount({ address: relayerAddress }),
    }).toEqual(before);

    await refillPot();
    expect(await relayer.waitForDecision(operationId, { after: Date.now() })).toBe('executed');
  } finally {
    await stopHolding();
  }

  const relayerTx = await readRelayerTransaction(l1Client, await relayerTransactionHash(), {
    token: flow.token,
    executor: relayer.executor,
    relayer: relayer.relayer,
    subsidy: flow.subsidy,
  });
  await expectLadderRelayerTransaction(relayer, flow, relayerTx, {
    step: 'hold',
    subsidy: 'pays',
    ethUsd: rungEthUsd(rung),
  });
  return relayerTx;
}

/**
 * Expects a ladder's relayer transaction to show the rule's two sides at the rung's ETH/USD price.
 *
 * - Liveness: the relayer executed the operation, and the payout covers both the `minPayout` that it sent and the gas
 *   that the relayer transaction used. The payout is the user's share plus the subsidy's share, and the subsidy pays a
 *   share unless the rung is below its range.
 * - No overpay: the subsidy's share stays within the flow's pricing.
 *
 * It also checks the conditions that the floor depends on. For a `rise` or `fall` rung, the base fee moved between the
 * block that the relayer quoted and the block that included the relayer transaction. The relayer bid the capped quiet
 * tip, so recent blocks paid no tips and the floor depends only on the rung.
 */
export async function expectLadderRelayerTransaction(
  relayer: LadderRelayer,
  flow: LadderFlow,
  relayerTx: RelayerTransaction,
  { step, subsidy, ethUsd = LADDER_ETH_USD }: LadderExpectation,
): Promise<void> {
  const ethUsdAnswer = feedAnswer(ethUsd);
  getLogger().info(
    `${flow.name}: executed at base fee ${relayerTx.baseFeePerGas} wei and priority fee ` +
      `${relayerTx.tx.maxPriorityFeePerGas} wei, gas used ${relayerTx.receipt.gasUsed}; payout ${relayerTx.payout} ` +
      `(share ${flow.share}, subsidy ${relayerTx.subsidyPaid}), requiredPayout ${relayerTx.requiredPayout}`,
  );

  expectRelayerTransactionPaysItsGas(relayerTx, relayer.relayer, ethUsdAnswer);
  expect(relayerTx.payout).toBe(flow.share + relayerTx.subsidyPaid);
  if (subsidy === 'pays') {
    expect(relayerTx.subsidyPaid).toBeGreaterThan(0n);
  } else {
    expect(relayerTx.subsidyPaid).toBe(0n);
  }

  expect(relayerTx.tx.maxPriorityFeePerGas).toBe(RELAYER_QUIET_PRIORITY_FEE_PER_GAS);
  if (step !== 'hold') {
    expectBaseFeeMoved(relayerTx, step);
  }

  await flow.expectSubsidyBound(relayerTx, ethUsdAnswer);
}

/**
 * Expects the base fee of the block that included `relayerTx` to lie beyond the base fee that the relayer quoted, in
 * the direction of `step`. The fee ceiling is `floor(quoted base fee * (1 + headroom)) + tip`, so the quoted base fee
 * lies in a range of integers. A rise must be above that range, and a fall below it.
 */
function expectBaseFeeMoved(relayerTx: RelayerTransaction, step: Exclude<L1BaseFeeStep, 'hold'>): void {
  const maxBaseFeePerGas = relayerTx.tx.maxFeePerGas! - relayerTx.tx.maxPriorityFeePerGas!;
  const scale = 10_000n + MAX_FEE_HEADROOM_BPS;
  const quotedAtLeast = (maxBaseFeePerGas * 10_000n + scale - 1n) / scale;
  const quotedAtMost = ((maxBaseFeePerGas + 1n) * 10_000n - 1n) / scale;
  const included = relayerTx.baseFeePerGas;
  const moved = step === 'rise' ? included > quotedAtMost : included < quotedAtLeast;
  if (!moved) {
    throw new Error(
      `The ${step} rung did not move the base fee: quoted at ${quotedAtLeast} to ${quotedAtMost} wei, included at ` +
        `${included} wei`,
    );
  }
}

/**
 * Expects a relayer transaction that only the subsidy made profitable: the user's `share` (a fee or a tip) is below the
 * required payout, so the relayer executed the operation only because the payout it quoted counted the subsidy.
 */
export function expectExecutedOnTheSubsidy(relayerTx: RelayerTransaction, share: bigint): void {
  expect(share).toBeLessThan(relayerTx.requiredPayout);
  expect(relayerTx.payout).toBe(share + relayerTx.subsidyPaid);
  expect(relayerTx.payout).toBeGreaterThanOrEqual(relayerTx.requiredPayout);
}
