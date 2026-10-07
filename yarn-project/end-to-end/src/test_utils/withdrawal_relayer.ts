import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { WithdrawalSubsidyAbi } from '@oxide/l1-contracts';
import type { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { withdrawalBroadcastOperation } from '@oxide/oxide-client/exit_operation.js';
import { computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type PendingL1Operation, type SqliteStateStore } from '@oxide/oxide-relayer';

import { expect } from '@jest/globals';
import { type Address, type Hex, getContract } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { getL1PrivateKey, getL1RpcUrl } from './l1/l1.js';
import { FEED_DECIMALS } from './l1/price_feed_stub.js';
import type { Settlement } from './l1/settlement.js';
import type { Portal } from './portal/portal.js';
import { type RelayerDecision, RelayerHarness, relayerDeploymentFor } from './relayer_harness.js';
import type { RollupSetup } from './rollup/rollup_setup.js';

export const WITHDRAWAL_RELAYER_POLL_INTERVAL_MS = 5_000;

/** `IExecutor.Flow`: the money leaving a portal that the withdrawal subsidy prices. */
export const EXIT_FLOW = {
  withdrawal: 0,
  frozenNotesRefund: 1,
  frozenDepositRefund: 2,
  unprocessedDepositRefund: 3,
} as const;

export type ExitFlow = (typeof EXIT_FLOW)[keyof typeof EXIT_FLOW];

/**
 * A running production relayer that settles the withdrawals of one portal. Every read goes to the state of that
 * portal, also when the relayer is pinned to another deployment.
 */
export interface WithdrawalRelayer {
  /** The state of `portal`, the deployment under test. */
  store: SqliteStateStore;
  /** The relayer key's address, which receives the payouts. */
  relayer: EthAddress;
  executor: EthAddress;
  /** {@link RelayerHarness.waitForOperation} on {@link WithdrawalRelayer.store}. */
  waitForOperation(operationId: Hex, predicate?: (row: PendingL1Operation) => boolean): Promise<PendingL1Operation>;
  /** {@link RelayerHarness.waitForDecision} on {@link WithdrawalRelayer.store}. */
  waitForDecision(operationId: Hex, options?: { after?: number }): Promise<RelayerDecision>;
  stop(): Promise<void>;
}

/**
 * Starts a relayer that settles withdrawals from `portal` at the production profit floor. With `pinned`, the relayer
 * is pinned to that other deployment and finds `portal` as a historical manifest entry.
 */
export async function startWithdrawalRelayer(
  rollupSetup: RollupSetup,
  portal: Portal,
  broadcaster: BroadcasterContract,
  pinned?: { portal: Portal; broadcaster: BroadcasterContract },
): Promise<WithdrawalRelayer> {
  const relayerPrivateKey = getL1PrivateKey(9);
  // The relayer rebuilds the payloads itself, so it settles only withdrawals through the executor it knows. Each
  // deployment's withdrawal subsidy pays only withdrawals that its own executor relays.
  const deploymentOf = (deploymentPortal: Portal, deploymentBroadcaster: BroadcasterContract, label: string) =>
    relayerDeploymentFor(deploymentPortal, rollupSetup, {
      label,
      broadcaster: deploymentBroadcaster.address.toString(),
      operationExecutor: deploymentPortal.operationExecutorAddress.toString(),
    });
  const harness = await RelayerHarness.start({
    rollupSetup,
    tempDirPrefix: 'oxide-relayer-withdrawal-l1-op-e2e-',
    relayerPrivateKey,
    deployment: deploymentOf(pinned?.portal ?? portal, pinned?.broadcaster ?? broadcaster, 'local'),
    historical: pinned ? [deploymentOf(portal, broadcaster, 'historical')] : [],
    // Only the portal under test submits a withdrawal; the other worker stays idle.
    teeSigner: portal.signer,
    config: {
      readL1RpcUrl: getL1RpcUrl(rollupSetup),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      modes: ['l1-operations'],
      signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_RELAYER_PRIVATE_KEY' },
      disableSubmission: false,
      // The production profit policy: the processor tip has to cover the relayer's own gas.
      allowUnprofitable: false,
      l1OperationsPollIntervalMs: WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
      l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
    },
  });
  const store = pinned ? harness.historicalStores[0] : harness.store;
  return {
    store,
    relayer: EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address),
    executor: portal.operationExecutorAddress,
    waitForOperation: (operationId, predicate) => harness.waitForOperation(operationId, predicate, store),
    waitForDecision: (operationId, options) => harness.waitForDecision(operationId, { ...options, store }),
    stop: () => harness.stop(),
  };
}

/**
 * Expects the relayer to defer `operationId` because its payout does not cover the gas: two consecutive quotes leave
 * it pending, short of the floor, with no attempt charged. So the relayer keeps the operation for a later, cheaper
 * block.
 */
export async function expectDeferred(relayer: WithdrawalRelayer, operationId: Hex): Promise<void> {
  expect(await relayer.waitForDecision(operationId)).toBe('unprofitable');
  expect(await relayer.store.getPendingL1Operation(operationId)).toMatchObject({
    status: 'pending',
    lastReason: 'unprofitable',
    attempts: 0,
  });
}

/** How much less gas than a settlement used the withdrawal subsidy may pay for: its forge calibration's tolerance. */
const EXIT_PRICING_TOLERANCE_GAS = 2_000n;

/**
 * Expects the withdrawal subsidy of `portal` to have paid for no more gas than `settlement` used, and for no less than
 * that gas less {@link EXIT_PRICING_TOLERANCE_GAS}. The subsidy prices its gas at the settlement's gas price capped at
 * the base fee plus its priority allowance, less the start price of `flow`. The forge tests of `WithdrawalSubsidy` pin
 * the formula. `ethUsdAnswer` is the feed answer of the settlement.
 */
export async function expectWithdrawalSubsidyWithinGas(
  l1Client: ExtendedViemWalletClient,
  portal: Portal,
  settlement: Settlement,
  ethUsdAnswer: bigint,
  flow: ExitFlow = EXIT_FLOW.withdrawal,
): Promise<void> {
  const subsidy = getContract({
    address: portal.withdrawalSubsidyAddress.toString() as Address,
    abi: WithdrawalSubsidyAbi,
    client: l1Client,
  });
  const [startPrice] = await subsidy.read.$flowPricing([flow]);

  const { effectiveGasPrice, gasUsed } = settlement.receipt;
  const cappedGasPrice =
    effectiveGasPrice < settlement.baseFeePerGas + MAX_PRIORITY_FEE_WEI
      ? effectiveGasPrice
      : settlement.baseFeePerGas + MAX_PRIORITY_FEE_WEI;
  const pricedGasPrice = cappedGasPrice > startPrice ? cappedGasPrice - startPrice : 0n;
  const priceGas = (gas: bigint) => (gas * pricedGasPrice * ethUsdAnswer) / 10n ** BigInt(FEED_DECIMALS);
  expect(settlement.subsidyPaid).toBeLessThanOrEqual(priceGas(gasUsed));
  expect(settlement.subsidyPaid).toBeGreaterThanOrEqual(priceGas(gasUsed - EXIT_PRICING_TOLERANCE_GAS));
}

/**
 * The first account deposits `amount` into `portal` and stores the note on L2. The note holds what the portal credits:
 * `amount` less the portal's FPC funding cut.
 */
export async function depositToAlice(rollupSetup: RollupSetup, portal: Portal, amount: bigint): Promise<void> {
  await depositAndStoreFor(rollupSetup, portal, rollupSetup.context.accounts[0], amount);
}

/** {@link depositToAlice} for the funded account `owner`. */
export async function depositAndStoreFor(
  rollupSetup: RollupSetup,
  portal: Portal,
  owner: AztecAddress,
  amount: bigint,
): Promise<void> {
  const sharedSecretSalt = Fr.random();
  const { event } = await portal.deposit(owner, amount, sharedSecretSalt);
  const { leafIndex: messageLeafIndex, messageKey, amount: credited } = event!;
  await rollupSetup.makeInboxMessageConsumable(messageKey);
  await portal.storeDeposit(owner, credited, sharedSecretSalt, messageLeafIndex);
}

/**
 * The first account, or `withdrawal.from`, burns `amount` to `l1Recipient` and broadcasts the withdrawal as one L2 tx.
 * The broadcast carries no withdrawal fields: it names the withdrawal subsidy, which forwards to the Portal, and the
 * `withdraw` selector, and the relayer rebuilds the call in full once the burn's message is consumable.
 */
export async function withdrawWithBroadcast(
  rollupSetup: RollupSetup,
  portal: Portal,
  broadcaster: BroadcasterContract,
  withdrawal: { from?: AztecAddress; l1Recipient: EthAddress; amount: bigint; processorTip: bigint; proverTip: bigint },
): Promise<{ operationId: Hex; broadcastCalldata: Buffer; receipt: TxReceipt }> {
  const alice = withdrawal.from ?? rollupSetup.context.accounts[0];
  const operation = withdrawalBroadcastOperation({
    withdrawalSubsidy: portal.withdrawalSubsidyAddress,
    payoutToken: EthAddress.fromString(portal.token.address),
  });
  const broadcastCalldata = operation.calldata;
  const { receipt } = await portal
    .withdrawOps(alice, withdrawal.l1Recipient, withdrawal.amount, withdrawal.processorTip, withdrawal.proverTip)
    .submit(alice, [broadcastL1Operation(broadcaster, operation)]);
  return { operationId: computeL1OperationId(operation, receipt.txHash), broadcastCalldata, receipt };
}
