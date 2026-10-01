import { Fr } from '@aztec/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { TxReceipt } from '@aztec/stdlib/tx';

import { WithdrawalSubsidyAbi, deployOperationExecutor, encodeWithdrawalBroadcast } from '@oxide/l1-contracts';
import type { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type PendingL1Operation, type SqliteStateStore } from '@oxide/oxide-relayer';

import { expect } from '@jest/globals';
import { type Address, type Hex, getContract } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { getL1PrivateKey, getL1RpcUrl } from './l1/l1.js';
import { FEED_DECIMALS } from './l1/price_feed_stub.js';
import type { Settlement } from './l1/settlement.js';
import type { Portal } from './portal/portal.js';
import { RelayerHarness, relayerDeploymentFor } from './relayer_harness.js';
import type { RollupSetup } from './rollup/rollup_setup.js';

export const WITHDRAWAL_RELAYER_POLL_INTERVAL_MS = 5_000;

/** `IExecutor.Flow.Withdrawal`. */
const WITHDRAWAL_FLOW = 0;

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
  const executor = await deployOperationExecutor(rollupSetup.context.deployL1ContractsValues.l1Client);
  // The relayer rebuilds the payloads itself, so it settles only withdrawals through the executor it knows.
  const deploymentOf = (deploymentPortal: Portal, deploymentBroadcaster: BroadcasterContract, label: string) =>
    relayerDeploymentFor(deploymentPortal, rollupSetup, {
      label,
      broadcaster: deploymentBroadcaster.address.toString(),
      operationExecutor: executor.toString(),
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
    executor,
    waitForOperation: (operationId, predicate) => harness.waitForOperation(operationId, predicate, store),
    stop: () => harness.stop(),
  };
}

/**
 * Expects the relayer to defer `operationId` because its payout does not cover the gas: pending, short of the floor,
 * and no attempt charged. It then waits for the next quote and expects the same result, so the relayer keeps the
 * operation for a later, cheaper block. A failed evaluation also defers without an attempt, so each check reads the
 * reason too.
 */
export async function expectDeferred(relayer: WithdrawalRelayer, operationId: Hex): Promise<void> {
  const isDeferred = (row: PendingL1Operation) =>
    row.status === 'pending' && row.lastReason === 'unprofitable' && row.attempts === 0;
  const deferred = await relayer.waitForOperation(operationId, isDeferred);
  const quotedAt = deferred.lastCheckedAt!.getTime();
  const requoted = await relayer.waitForOperation(operationId, row => (row.lastCheckedAt?.getTime() ?? 0) > quotedAt);
  expect(requoted).toMatchObject({ status: 'pending', lastReason: 'unprofitable', attempts: 0 });
}

/**
 * Expects the withdrawal subsidy of `portal` to have paid no more in `settlement` than the gas it prices: its modeled
 * gas, at the settlement's gas price capped at the base fee plus its priority allowance, less its start price. The
 * modeled gas must be no more than the gas the settlement used, so the subsidy pays for no more gas than the relayer
 * spent. The forge tests of `WithdrawalSubsidy` pin the formula. `ethUsdAnswer` is the feed answer of the settlement.
 */
export async function expectWithdrawalSubsidyWithinGas(
  l1Client: ExtendedViemWalletClient,
  portal: Portal,
  settlement: Settlement,
  ethUsdAnswer: bigint,
): Promise<void> {
  const subsidy = getContract({
    address: portal.withdrawalSubsidyAddress.toString() as Address,
    abi: WithdrawalSubsidyAbi,
    client: l1Client,
  });
  const modeledGas = await subsidy.read.WITHDRAWAL_TX_GAS();
  const maxPriorityFee = await subsidy.read.MAX_PRIORITY_FEE_WEI();
  const [startPrice] = await subsidy.read.$flowPricing([WITHDRAWAL_FLOW]);

  const { effectiveGasPrice } = settlement.receipt;
  const cappedGasPrice =
    effectiveGasPrice < settlement.baseFeePerGas + maxPriorityFee
      ? effectiveGasPrice
      : settlement.baseFeePerGas + maxPriorityFee;
  const pricedGasPrice = cappedGasPrice > startPrice ? cappedGasPrice - startPrice : 0n;
  expect(settlement.subsidyPaid).toBeLessThanOrEqual(
    (modeledGas * pricedGasPrice * ethUsdAnswer) / 10n ** BigInt(FEED_DECIMALS),
  );
  expect(modeledGas).toBeLessThanOrEqual(settlement.receipt.gasUsed);
}

/** The first account deposits `amount` into `portal` and stores the note on L2. */
export async function depositToAlice(rollupSetup: RollupSetup, portal: Portal, amount: bigint): Promise<void> {
  const [alice] = rollupSetup.context.accounts;
  const sharedSecretSalt = Fr.random();
  const { event } = await portal.deposit(alice, amount, sharedSecretSalt);
  const { leafIndex: messageLeafIndex, messageKey } = event!;
  await rollupSetup.makeInboxMessageConsumable(messageKey);
  await portal.storeDeposit(alice, amount, sharedSecretSalt, messageLeafIndex);
}

/**
 * The first account burns `amount` to `l1Recipient` and broadcasts the withdrawal as one L2 tx. The broadcast carries
 * no withdrawal fields: it pins the Portal and the `withdraw` selector, and the relayer rebuilds the call in full
 * once the burn's message is consumable.
 */
export async function withdrawWithBroadcast(
  rollupSetup: RollupSetup,
  portal: Portal,
  broadcaster: BroadcasterContract,
  withdrawal: { l1Recipient: EthAddress; amount: bigint; processorTip: bigint; proverTip: bigint },
): Promise<{ operationId: Hex; broadcastCalldata: Buffer; receipt: TxReceipt }> {
  const [alice] = rollupSetup.context.accounts;
  const broadcastCalldata = Buffer.from(encodeWithdrawalBroadcast().slice(2), 'hex');
  const operation = {
    target: portal.portal.address,
    payoutToken: EthAddress.fromString(portal.token.address),
    calldata: broadcastCalldata,
    condition: L1OperationCondition.messageInOutbox(),
  };
  const { receipt } = await portal
    .withdrawOps(alice, withdrawal.l1Recipient, withdrawal.amount, withdrawal.processorTip, withdrawal.proverTip)
    .submit(alice, [broadcastL1Operation(broadcaster, operation)]);
  return { operationId: computeL1OperationId(operation, receipt.txHash), broadcastCalldata, receipt };
}
