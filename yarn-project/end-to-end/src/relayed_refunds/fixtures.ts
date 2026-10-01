import { EthAddress } from '@aztec/aztec.js/addresses';
import { retryUntil } from '@aztec/foundation/retry';

import { deployOperationExecutor } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { type Hex, createTestClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { getL1PrivateKey, getL1RpcUrl } from '../test_utils/l1/l1.js';
import { type Portal, plainExecutorCall } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from '../test_utils/relayer_harness.js';
import type { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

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
  const { l1Client } = deployL1ContractsValues;
  const executor = await deployOperationExecutor(l1Client);
  const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
  const relayerPrivateKey = getL1PrivateKey(9);
  const address = privateKeyToAccount(relayerPrivateKey).address;
  const recipient = EthAddress.random();
  const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(getL1RpcUrl(rollupSetup)) });
  const relayer = await RelayerHarness.start({
    rollupSetup,
    tempDirPrefix: 'oxide-relayed-refunds-',
    relayerPrivateKey,
    teeSigner: portal.signer,
    deployment: relayerDeploymentFor(portal, rollupSetup, {
      broadcaster: broadcaster.address.toString(),
      operationExecutor: executor.toString(),
    }),
    config: {
      readL1RpcUrl: getL1RpcUrl(rollupSetup),
      flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
      modes: ['l1-operations'],
      signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_RELAYED_REFUNDS_RELAYER_KEY' },
      disableSubmission: false,
      allowUnprofitable: false,
      l1OperationsPollIntervalMs: 1_000,
      l1OperationsSubmission: { retryBackoffMs: 1, maxPendingAgeMs: 48 * 60 * 60_000 },
    },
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
    stop: () => relayer.stop(),
    // The OperationExecutor collects the tip and the subsidy, then pays the relayer that ran the operation.
    executorCall: (refundTip: bigint) =>
      plainExecutorCall(portal, recipient, {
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
      // Clear setup transactions from fee history, then start each refund at the same base fee.
      await anvil.mine({ blocks: 5 });
      await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: 700_000_000n });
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
