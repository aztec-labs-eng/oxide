import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import type { SqliteStateStore } from '@oxide/oxide-relayer';
import { DEFAULT_MAX_FEE_HEADROOM_PERCENT } from '@oxide/oxide-relayer/l1_operations/submitter.js';

import { expect } from '@jest/globals';
import { type Hex, parseGwei } from 'viem';

import { type L1BaseFeeStep, holdL1BaseFee, setEthUsdPrice } from './l1/gas.js';
import { FEED_DECIMALS } from './l1/price_feed_stub.js';
import type { RelayerDecision, RelayerHarness } from './relayer_harness.js';
import type { RollupSetup } from './rollup/rollup_setup.js';

/**
 * The gas ladder: the L1 conditions under which a user's operation must still settle when its subsidy is sufficient
 * (a funded pot whose cap does not bind). The relayer runs at the production floor, so a rung that settles is one where
 * a profitable relayer exists.
 *
 * The rungs cover the relayer profitability doc of 29 September 2026: a mainnet base fee of 1.3 to 2.4 gwei, and its
 * 5 gwei target. `rise` and `fall` move the base fee one EIP-1559 step (12.5%) between the relayer's quote and the
 * settlement's block: a rise raises the gas the relayer pays, and a fall lowers the subsidy the settlement earns.
 */
export interface GasRung {
  name: string;
  baseFeeWei: bigint;
  step: L1BaseFeeStep;
}

export const GAS_LADDER: GasRung[] = [
  { name: '1 gwei', baseFeeWei: parseGwei('1'), step: 'hold' },
  { name: '2 gwei', baseFeeWei: parseGwei('2'), step: 'hold' },
  { name: '5 gwei', baseFeeWei: parseGwei('5'), step: 'hold' },
  { name: '5 gwei, rising a step each block', baseFeeWei: parseGwei('5'), step: 'rise' },
  { name: '5 gwei, falling a step each block', baseFeeWei: parseGwei('5'), step: 'fall' },
];

/** The ETH/USD price, in whole dollars, of every rung: mainnet's on 29 September 2026. */
export const LADDER_ETH_USD = 2_741n;

/**
 * The ETH/USD price that holds every operation between rungs. At this price the relayer's floor is far above any
 * payout a capped subsidy can reach, even with no base fee. Only the relayer and the Oxide subsidies read the feed, so
 * the sequencer and the prover see no change.
 */
const GATE_ETH_USD = 1_000_000_000n;

/** The relayer's fee ceiling is the fee it quotes plus this headroom, in basis points. */
const MAX_FEE_HEADROOM_BPS = BigInt(Math.round(DEFAULT_MAX_FEE_HEADROOM_PERCENT * 100));

const feedAnswer = (ethUsd: bigint) => ethUsd * 10n ** BigInt(FEED_DECIMALS);

/** Holds every operation the relayer could settle, until the next rung lifts the gate. */
export async function closeGate(rollupSetup: RollupSetup): Promise<void> {
  await setEthUsdPrice(rollupSetup, feedAnswer(GATE_ETH_USD));
}

/**
 * Runs `rung` for an operation that the gate holds: pins the base fee, lifts the gate to {@link LADDER_ETH_USD}, and
 * returns what the relayer decides in the evaluations it writes after that. The base fee stays pinned until the
 * decision, so a settlement lands at the rung. The caller closes the gate again after the rung.
 */
export async function decideAtRung(
  rollupSetup: RollupSetup,
  harness: RelayerHarness,
  operationId: Hex,
  rung: GasRung,
  store?: SqliteStateStore,
): Promise<{ decision: RelayerDecision; baseFeeWei: bigint }> {
  const stopHolding = await holdL1BaseFee(rollupSetup, rung.baseFeeWei, { step: rung.step });
  try {
    await setEthUsdPrice(rollupSetup, feedAnswer(LADDER_ETH_USD));
    const decision = await harness.waitForDecision(operationId, { after: Date.now(), store });
    const { baseFeePerGas } = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlock();
    return { decision, baseFeeWei: baseFeePerGas! };
  } finally {
    await stopHolding();
  }
}

/**
 * Expects the settlement `hash` to have paid the relayer `payout` (in token units pegged 1:1 to USD) at least what its
 * gas cost at {@link LADDER_ETH_USD}. For a `rise` or `fall` rung, it first checks that the base fee moved between the
 * block the relayer quoted and the block the settlement landed in.
 */
export async function expectProfitableSettlement(
  l1Client: ExtendedViemWalletClient,
  { hash, relayer, payout, rung }: { hash: Hex; relayer: EthAddress; payout: bigint; rung: GasRung },
): Promise<void> {
  const receipt = await l1Client.getTransactionReceipt({ hash });
  expect(receipt.status).toBe('success');
  expect(receipt.from.toLowerCase()).toBe(relayer.toString().toLowerCase());

  if (rung.step !== 'hold') {
    // The fee ceiling is the quoted base fee plus the priority fee, plus the headroom, and the tx carries both.
    const tx = await l1Client.getTransaction({ hash });
    const quotedBaseFee = (tx.maxFeePerGas! * 10_000n) / (10_000n + MAX_FEE_HEADROOM_BPS) - tx.maxPriorityFeePerGas!;
    const { baseFeePerGas: includedBaseFee } = await l1Client.getBlock({ blockNumber: receipt.blockNumber });
    const moved = rung.step === 'rise' ? includedBaseFee! > quotedBaseFee : includedBaseFee! < quotedBaseFee;
    if (!moved) {
      throw new Error(
        `The ${rung.step} rung did not move the base fee: quoted at ${quotedBaseFee} wei, included at ` +
          `${includedBaseFee} wei`,
      );
    }
  }

  // Wei times USD per ETH is the cost in the 18-decimal, USD-pegged token's base units.
  const cost = receipt.gasUsed * receipt.effectiveGasPrice * LADDER_ETH_USD;
  expect(payout).toBeGreaterThanOrEqual(cost);
}
