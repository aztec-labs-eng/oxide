import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { InboxContract } from '@aztec/ethereum/contracts';
import { defaultL1TxUtilsConfig } from '@aztec/ethereum/l1-tx-utils';
import { retryUntil } from '@aztec/foundation/retry';

import { OperationExecutorAbi, PoolAbi, deployOperationExecutor } from '@oxide/l1-contracts';
import { type ProcessWithdrawalRequest, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';
import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import {
  buildProcessRefundFrozenDepositRequest,
  buildProcessRefundFrozenNotesRequest,
  buildProcessRefundUnprocessedDepositRequest,
} from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, createTestClient, encodeFunctionData, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { buildInboxSiblingPath } from './test_utils/inbox_sibling_path.js';
import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1.js';
import { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { FEED_ANSWER, FEED_DECIMALS } from './test_utils/price_feed_stub.js';
import { recipientPreimageAndFbsk } from './test_utils/proof_validation.js';
import { RelayerHarness } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 300_000;
const REFUND_AMOUNT = 1_000n * 10n ** 18n;
const TOTAL_PORTAL_BALANCE = 3n * REFUND_AMOUNT;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
const MAX_SUBSIDY_PER_REFUND = 100_000n * 10n ** 18n;
const L1_OPERATIONS_POLL_INTERVAL_MS = 1_000;
const GAS_PRICE_WEI = 100_000_000n;

type RefundKind = 'frozen notes' | 'frozen deposit' | 'unprocessed deposit';

interface BroadcastRefund {
  kind: RefundKind;
  operationId: Hex;
  recipient: EthAddress;
}

describe.each([
  { funding: 'tip-funded', refundTip: 10n ** 18n, subsidyRequired: false },
  // This tip covers the remaining overhead, but cannot fund execution without the subsidy.
  { funding: 'subsidy-dependent', refundTip: 5n * 10n ** 16n, subsidyRequired: true },
  // Under the current subsidy policy, this fixture cannot cover the relayer's gas budget without a tip.
  { funding: 'zero-tip', refundTip: 0n, subsidyRequired: true },
])('e2e_l1_operation_refunds ($funding)', ({ refundTip, subsidyRequired }) => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let relayer: RelayerHarness | undefined;
  let relayerAddress: Address;
  const refunds = new Map<RefundKind, BroadcastRefund>();
  const logger = getLogger();
  const previousPriorityFeeBump = process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE;
  const previousGasPriceMax = defaultL1TxUtilsConfig.maxGwei;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE = '0';
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 4 });
    logger.info('Rollup setup complete');
    const { accounts, aztecNode, deployL1ContractsValues, wallet } = rollupSetup.context;
    const [alice, bob, carol, dave] = accounts;
    const { l1Client, l1ContractAddresses, rollupVersion } = deployL1ContractsValues;
    const factory = new PortalFactory(rollupSetup);

    portal = await factory.deployPortal({
      mintAmount: TOTAL_PORTAL_BALANCE,
      subsidyPricing: {
        refundSubsidyStartPriceWei: 0n,
        maxSubsidyPerRefund: MAX_SUBSIDY_PER_REFUND,
      },
      subsidyBudget: SUBSIDY_BUDGET,
    });
    logger.info('Portal deployment complete');

    logger.info('Creating a frozen note and an absorbed, unspent deposit');
    const noteDepositSecret = Fr.random();
    const frozenDepositSecret = Fr.random();
    const noteDeposit = await portal.deposit(alice, REFUND_AMOUNT, noteDepositSecret);
    const frozenDeposit = await portal.deposit(carol, REFUND_AMOUNT, frozenDepositSecret);
    await rollupSetup.makeInboxMessageConsumable(noteDeposit.event!.messageKey, frozenDeposit.event!.messageKey);
    await portal.storeDeposit(alice, REFUND_AMOUNT, noteDepositSecret, noteDeposit.event!.leafIndex);
    const materializeReceipt = await portal.transfer(alice, bob, REFUND_AMOUNT);
    await rollupSetup.waitForReceiptProven(materializeReceipt);
    logger.info('Frozen-note and frozen-deposit state complete');

    logger.info('Creating a deposit that is absorbed by the inbox after the last proven checkpoint');
    const unprocessedDepositSecret = Fr.random();
    const unprocessedDeposit = await portal.deposit(dave, REFUND_AMOUNT, unprocessedDepositSecret);
    const depositCheckpoint = unprocessedDeposit.event!.leafIndex / 1024n + 1n;
    while ((await portal.getInboxInProgress()) <= depositCheckpoint) {
      await rollupSetup.advanceL2Block();
    }
    logger.info('Unprocessed-deposit state complete');

    await portal.freeze();
    logger.info('Portal freeze complete');

    const l1Context = {
      portal: portal.portal,
      chain: aztecNode,
      signer: portal.signer,
      l2Token: portal.contract.address,
    };
    const frozenNotesRecipient = EthAddress.random();
    const frozenDepositRecipient = EthAddress.random();
    const unprocessedDepositRecipient = EthAddress.random();
    const notesToRefund = await getRefundableFrozenNotes(
      portal.portal,
      portal.contract,
      aztecNode,
      bob,
      portal.resolveSpendMetadata,
    );
    expect(notesToRefund).toHaveLength(1);

    const carolPreimage = await recipientPreimageAndFbsk(rollupSetup, carol);
    const davePreimage = await recipientPreimageAndFbsk(rollupSetup, dave);
    const requests: Array<{ kind: RefundKind; recipient: EthAddress; request: ProcessWithdrawalRequest }> = [
      {
        kind: 'frozen notes',
        recipient: frozenNotesRecipient,
        request: await buildProcessRefundFrozenNotesRequest(l1Context, {
          l1Recipient: frozenNotesRecipient,
          notesToRefund,
          processorTip: refundTip,
          resolveSpendMetadata: portal.resolveSpendMetadata,
        }),
      },
      {
        kind: 'frozen deposit',
        recipient: frozenDepositRecipient,
        request: await buildProcessRefundFrozenDepositRequest(l1Context, {
          l1Recipient: frozenDepositRecipient,
          amount: REFUND_AMOUNT,
          processorTip: refundTip,
          sharedSecretSalt: frozenDepositSecret,
          l2Recipient: carol,
          l2RecipientAddressPreimage: carolPreimage.addressPreimage,
          l2RecipientMasterFallbackSecretKey: carolPreimage.masterFallbackSecretKey,
          l2RecipientMasterNullifierHidingKey: carolPreimage.masterNullifierHidingKey,
          messageKey: frozenDeposit.event!.messageKey,
          messageLeafIndex: frozenDeposit.event!.leafIndex,
        }),
      },
      {
        kind: 'unprocessed deposit',
        recipient: unprocessedDepositRecipient,
        request: await buildProcessRefundUnprocessedDepositRequest(l1Context, {
          l1Recipient: unprocessedDepositRecipient,
          amount: REFUND_AMOUNT,
          processorTip: refundTip,
          sharedSecretSalt: unprocessedDepositSecret,
          l2Recipient: dave,
          l2RecipientAddressPreimage: davePreimage.addressPreimage,
          l2RecipientMasterFallbackSecretKey: davePreimage.masterFallbackSecretKey,
          l2RecipientMasterNullifierHidingKey: davePreimage.masterNullifierHidingKey,
          messageLeafIndex: unprocessedDeposit.event!.leafIndex,
          inboxSiblingPath: await buildInboxSiblingPath(
            new InboxContract(l1Client, l1ContractAddresses.inboxAddress),
            unprocessedDeposit.event!.leafIndex,
          ),
        }),
      },
    ];
    logger.info('Three refund proofs complete');

    const { contract: broadcaster } = await SIPABroadcasterContract.deploy(wallet).send({ from: alice });
    const executor = await deployOperationExecutor(l1Client);
    const relayerPrivateKey = getL1PrivateKey(9);
    relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
    expect(await portal.token.read.balanceOf([relayerAddress])).toBe(0n);

    const anvil = createTestClient({ mode: 'anvil', chain: foundry, transport: http(getL1RpcUrl(rollupSetup)) });
    await anvil.setNextBlockBaseFeePerGas({ baseFeePerGas: 0n });
    // Keep local fees within the subsidy's priority-fee cap. Do not bypass the profitability check.
    defaultL1TxUtilsConfig.maxGwei = 0.1;

    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-l1-operation-refunds-',
      relayerPrivateKey,
      deployment: {
        chainId: BigInt(l1Client.chain.id),
        label: 'local',
        portal: portal.portal.address.toString(),
        pool: portal.pool.address.toString(),
        l2Token: portal.contract.address.toString(),
        rollupVersion: BigInt(rollupVersion),
        nameRegistry: rollupSetup.nameRegistry.toString(),
        accountMetadataRegistry: EthAddress.ZERO.toString(),
        sipaFactory: rollupSetup.sipaFactory.toString(),
        sipaBroadcaster: broadcaster.address.toString(),
        enclaveUrl: '',
        depositSubsidyManager: EthAddress.ZERO.toString(),
        withdrawalSubsidyManager: portal.withdrawalSubsidyManagerAddress.toString(),
        operationExecutor: executor.toString(),
        fpcFunder: portal.fpcFunderAddress.toString(),
      },
      config: {
        readL1RpcUrl: getL1RpcUrl(rollupSetup),
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        l1MinPriorityFeeGwei: 0.1,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_L1_OPERATION_REFUND_RELAYER_KEY' },
        resolverScope: 'all',
        resolverAllowlist: [],
        workerId: 'e2e-l1-operation-refunds',
        leaseTtlMs: 30_000,
        depositPollIntervalMs: 10_000,
        disableSubmission: false,
        allowUnprofitable: false,
        l1OperationsPollIntervalMs: L1_OPERATIONS_POLL_INTERVAL_MS,
        l1OperationsSubmission: { retryBackoffMs: 1, maxRetries: 10 },
      },
    });
    logger.info('Relayer started');

    for (const item of requests) {
      const poolCalldata = encodeFunctionData({
        abi: PoolAbi,
        functionName: 'processWithdrawals',
        args: [
          portal.portal.address.toString(),
          portal.withdrawalSubsidyManagerAddress.toString(),
          [{ processData: item.request.processData, subsidyContext: toRewardContextArgs(item.request.subsidyContext) }],
        ],
      });
      const operation: BroadcastL1Operation = {
        target: portal.pool.address,
        payoutToken: EthAddress.fromString(portal.token.address),
        calldata: Buffer.from(poolCalldata.slice(2), 'hex'),
        condition: L1OperationCondition.immediate(),
      };
      const operationId = computeL1OperationId(operation);
      const [quotedBlock] = await l1Client.simulateBlocks({
        blocks: [
          {
            calls: [
              {
                to: executor.toString(),
                abi: OperationExecutorAbi,
                functionName: 'execute',
                args: [operation.target.toString(), poolCalldata, operation.payoutToken.toString(), 0n],
                from: relayerAddress,
                gasPrice: GAS_PRICE_WEI,
              },
            ],
          },
        ],
      });
      const quote = quotedBlock.calls[0];
      if (quote.status === 'failure') {
        throw quote.error;
      }
      logger.info('Refund execution quote', {
        kind: item.kind,
        payout: quote.result.toString(),
        gasUsed: quote.gasUsed.toString(),
      });
      expect(quote.result).toBeGreaterThan(refundTip);
      const executionCost = (quote.gasUsed * GAS_PRICE_WEI * FEED_ANSWER) / 10n ** BigInt(FEED_DECIMALS);
      if (subsidyRequired) {
        expect(refundTip).toBeLessThan(executionCost);
      } else {
        expect(refundTip).toBeGreaterThan(executionCost);
      }
      if (refundTip > 0n) {
        expect(quote.result).toBeGreaterThan(executionCost);
      } else {
        expect(quote.result).toBeLessThan(executionCost);
      }
      await broadcastL1Operation(broadcaster, operation).send({ from: alice });
      refunds.set(item.kind, { kind: item.kind, operationId, recipient: item.recipient });
      logger.info(`${item.kind} operation broadcast`);
    }
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await relayer?.stop();
    } finally {
      try {
        await rollupSetup?.teardown();
      } finally {
        if (previousPriorityFeeBump === undefined) {
          delete process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE;
        } else {
          process.env.L1_PRIORITY_FEE_BUMP_PERCENTAGE = previousPriorityFeeBump;
        }
        defaultL1TxUtilsConfig.maxGwei = previousGasPriceMax;
      }
    }
  });

  it.each<RefundKind>(['frozen notes', 'frozen deposit', 'unprocessed deposit'])(
    'handles a %s refund',
    async kind => {
      const refund = refunds.get(kind)!;
      await retryUntil(
        async () => {
          relayer!.assertHealthy();
          const operation = await relayer!.store.getPendingL1Operation(refund.operationId);
          if (operation?.status === 'dropped' || operation?.status === 'blocked') {
            throw new Error(`${kind} refund reached terminal status ${operation.status}`);
          }
          if (refundTip === 0n) {
            return operation?.status === 'pending' && operation.lastReason === 'unprofitable' ? true : undefined;
          }
          return operation?.status === 'executed' ? true : undefined;
        },
        `${kind} L1 operation ${refundTip === 0n ? 'profitability deferral' : 'execution'}`,
        60,
        1,
      ).catch(async (error: unknown) => {
        const operation = await relayer!.store.getPendingL1Operation(refund.operationId);
        const balance = await portal.getPublicTokenBalance(refund.recipient);
        throw new Error(
          `${kind}: status=${operation?.status}, reason=${operation?.lastReason}, attempts=${operation?.attempts}, recipientBalance=${balance}`,
          { cause: error },
        );
      });
      expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(
        refundTip === 0n ? 0n : REFUND_AMOUNT - refundTip,
      );
    },
    TIMEOUT,
  );

  it('accounts for relayer refund funding', async () => {
    if (refundTip === 0n) {
      for (const refund of refunds.values()) {
        expect(await relayer!.store.getPendingL1Operation(refund.operationId)).toMatchObject({
          status: 'pending',
          lastReason: 'unprofitable',
          attempts: 0,
        });
      }
      expect(await portal.token.read.balanceOf([relayerAddress])).toBe(0n);
      expect(await portal.token.read.balanceOf([portal.withdrawalSubsidyManagerAddress.toString()])).toBe(
        SUBSIDY_BUDGET,
      );
      expect(await portal.getPortalBalance()).toBe(TOTAL_PORTAL_BALANCE);
      return;
    }
    for (const refund of refunds.values()) {
      expect((await relayer!.store.getPendingL1Operation(refund.operationId))?.status).toBe('executed');
    }
    const payout = await portal.token.read.balanceOf([relayerAddress]);
    expect(payout).toBeGreaterThan(3n * refundTip);
    expect(await portal.token.read.balanceOf([portal.withdrawalSubsidyManagerAddress.toString()])).toBe(
      SUBSIDY_BUDGET - (payout - 3n * refundTip),
    );
    expect(await portal.getPortalBalance()).toBe(0n);
  });
});
