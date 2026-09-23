import { EthAddress } from '@aztec/aztec.js/addresses';
import { defaultL1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';
import { retryUntil } from '@aztec/foundation/retry';

import { deployOperationExecutor } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { buildPlainExecutorCall } from '@oxide/oxide-lib/plain_withdrawal.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { type Hex, createTestClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { getL1PrivateKey, getL1RpcUrl } from '../test_utils/l1.js';
import type { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RelayerHarness } from '../test_utils/relayer_harness.js';
import type { RollupSetup } from '../test_utils/rollup_setup.js';

export function createRefundPortal(rollupSetup: RollupSetup, mintAmount: bigint) {
  return new PortalFactory(rollupSetup).deployPortal({
    mintAmount,
    subsidyPricing: {
      refundSubsidyStartPriceWei: 0n,
      maxSubsidyPerRefund: 100_000n * 10n ** 18n,
    },
    subsidyBudget: 0n,
  });
}

export type RefundRelayer = Awaited<ReturnType<typeof startRefundRelayer>>;

export async function startRefundRelayer(rollupSetup: RollupSetup, portal: Portal) {
  const { accounts, deployL1ContractsValues, wallet } = rollupSetup.context;
  const { l1Client, rollupVersion } = deployL1ContractsValues;
  const executor = await deployOperationExecutor(l1Client);
  const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
  const relayerPrivateKey = getL1PrivateKey(9);
  const address = privateKeyToAccount(relayerPrivateKey).address;
  const recipient = EthAddress.random();
  const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(getL1RpcUrl(rollupSetup)) });
  // The relayer bids the priority fee that anvil suggests, but the subsidy pays at most 0.1 gwei above the base fee.
  // Keep the relayer fee ceiling within the subsidy's priority-fee cap. Do not bypass the profitability check.
  const previousMaxGwei = defaultL1TxUtilsConfig.maxGwei;
  defaultL1TxUtilsConfig.maxGwei = 0.1;
  const relayer = await RelayerHarness.start({
    rollupSetup,
    tempDirPrefix: 'oxide-relayed-refunds-',
    relayerPrivateKey,
    teeSigner: portal.signer,
    deployment: {
      chainId: BigInt(l1Client.chain.id),
      label: 'local',
      portal: portal.portal.address.toString(),
      l2Token: portal.contract.address.toString(),
      rollupVersion: BigInt(rollupVersion),
      nameRegistry: rollupSetup.nameRegistry.toString(),
      accountMetadataRegistry: EthAddress.ZERO.toString(),
      sipaFactory: rollupSetup.sipaFactory.toString(),
      broadcaster: broadcaster.address.toString(),
      enclaveUrl: '',
      depositSubsidy: EthAddress.ZERO.toString(),
      withdrawalSubsidy: portal.withdrawalSubsidyAddress.toString(),
      proverSubsidy: portal.proverSubsidyAddress.toString(),
      plainWithdrawalExecutor: portal.plainWithdrawalExecutorAddress.toString(),
      operationExecutor: executor.toString(),
      fpcFunder: portal.fpcFunderAddress.toString(),
    },
    config: {
      readL1RpcUrl: getL1RpcUrl(rollupSetup),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      modes: ['l1-operations'],
      signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_RELAYED_REFUNDS_RELAYER_KEY' },
      workerId: 'relayed-refunds',
      leaseTtlMs: 30_000,
      disableSubmission: false,
      allowUnprofitable: false,
      l1OperationsPollIntervalMs: 1_000,
      l1OperationsSubmission: { retryBackoffMs: 1, maxRetries: 10 },
    },
  }).catch((err: unknown) => {
    defaultL1TxUtilsConfig.maxGwei = previousMaxGwei;
    throw err;
  });

  async function getOperation(operationId: Hex) {
    relayer.assertHealthy();
    const operation = await relayer.store.getPendingL1Operation(operationId);
    if (operation?.status === 'dropped' || operation?.status === 'blocked') {
      throw new Error(`Refund reached ${operation.status}: ${operation.lastReason}`);
    }
    return operation;
  }

  return {
    address,
    recipient,
    async stop() {
      try {
        await relayer.stop();
      } finally {
        defaultL1TxUtilsConfig.maxGwei = previousMaxGwei;
      }
    },
    executorCall: (refundTip: bigint) =>
      buildPlainExecutorCall({
        executor: portal.plainWithdrawalExecutorAddress,
        recipient,
        relayerTip: refundTip,
        tipRecipient: executor,
        withdrawalSubsidy: portal.withdrawalSubsidyAddress,
      }),
    async fundSubsidy(amount: bigint) {
      await l1Client.waitForTransactionReceipt({
        hash: await portal.token.write.mint([portal.withdrawalSubsidyAddress.toString(), amount]),
      });
    },
    async broadcast(calldata: Hex) {
      const operation = {
        target: portal.portal.address,
        payoutToken: EthAddress.fromString(portal.token.address),
        calldata: Buffer.from(calldata.slice(2), 'hex'),
        condition: L1OperationCondition.immediate(),
      };
      // Start each refund at a zero base fee, so that the capped relayer fee ceiling can pay for inclusion.
      await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: 0n });
      await anvil.mine({ blocks: 1 });
      const ethBefore = await l1Client.getBalance({ address });
      await broadcastL1Operation(broadcaster, operation).send({ from: accounts[0] });
      return { operationId: computeL1OperationId(operation), ethBefore };
    },
    async waitForExecution(operationId: Hex) {
      return await retryUntil(
        async () => {
          const operation = await getOperation(operationId);
          return operation?.status === 'executed' ? operation : undefined;
        },
        'refund execution',
        60,
        1,
      );
    },
    async waitForDeferral(operationId: Hex) {
      return await retryUntil(
        async () => {
          const operation = await getOperation(operationId);
          return operation?.status === 'pending' && operation.lastReason === 'unprofitable' ? operation : undefined;
        },
        'refund profitability deferral',
        60,
        1,
      );
    },
    ethBalance: () => l1Client.getBalance({ address }),
    payout: () => portal.token.read.balanceOf([address]),
    subsidyBalance: () => portal.getPublicTokenBalance(portal.withdrawalSubsidyAddress),
  };
}
