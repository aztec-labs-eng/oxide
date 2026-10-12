import { type AztecAddress, CompleteAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { InboxContract } from '@aztec/ethereum/contracts';
import { retryUntil } from '@aztec/foundation/retry';

import {
  OperationExecutorAbi,
  OxidePortalAbi,
  UnprocessedDepositRefundVerifierAbi,
  deployOperationExecutor,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { type ArchiveRef, resolveFreezeArchive } from '@oxide/oxide-client/archive_ref.js';
import {
  buildRefundFrozenDepositPortalCalldata,
  buildRefundFrozenNotesPortalCalldata,
  buildRefundUnprocessedDepositPortalCalldata,
} from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import {
  type DepositRefundCandidate,
  type DepositRefundEligibility,
  type DepositRefundKind,
  classifyDepositRefund,
} from '@oxide/oxide-client/deposit_refund_eligibility.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, decodeFunctionData, hexToBigInt, toHex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { setNextL1BaseFee } from './test_utils/l1/gas.js';
import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1/l1.js';
import { FEED_ANSWER, FEED_DECIMALS } from './test_utils/l1/price_feed_stub.js';
import { Portal, plainExecutorCall } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { buildInboxSiblingPath } from './test_utils/rollup/inbox.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 300_000;
const REFUND_AMOUNT = 1_000n * 10n ** 18n;
const TOTAL_PORTAL_BALANCE = 3n * REFUND_AMOUNT;
const SUBSIDY_BUDGET = 1_000_000n * 10n ** 18n;
const MAX_SUBSIDY_PER_REFUND = 100_000n * 10n ** 18n;
const L1_OPERATIONS_POLL_INTERVAL_MS = 1_000;
// The gas price the relayer quotes and pays: anvil's minimum suggested tip of 1 gwei, capped at the priority fee that
// the subsidies pay for, on a zero base fee.
const GAS_PRICE_WEI = MAX_PRIORITY_FEE_WEI;
// The verifier's errors decode the refusal of a proof that the portal passes on to it.
const REPLAY_ABI = [...OxidePortalAbi, ...UnprocessedDepositRefundVerifierAbi];

type RefundKind = 'frozen notes' | 'frozen deposit' | 'unprocessed deposit';
/** The note deposit is spent on L2 before the freeze. */
type DepositName = 'note deposit' | 'frozen deposit' | 'unprocessed deposit';

interface BroadcastRefund {
  kind: RefundKind;
  operationId: Hex;
  recipient: EthAddress;
  calldata: Hex;
}

/** The nullifier plus the BN254 modulus: a different bytes32, but the same field element. */
function aliasedByTheModulus(nullifier: Hex): Hex {
  return toHex(hexToBigInt(nullifier) + Fr.MODULUS, { size: 32 });
}

describe.each([
  { funding: 'tip-funded', refundTip: 10n ** 18n, subsidyRequired: false, budget: SUBSIDY_BUDGET, executes: true },
  // This tip covers the overhead and fee reserve, but cannot fund execution without the subsidy.
  {
    funding: 'subsidy-dependent',
    refundTip: 10n ** 17n,
    subsidyRequired: true,
    budget: SUBSIDY_BUDGET,
    executes: true,
  },
  // `WithdrawalSubsidy` quotes a modeled per-flow gas, so a refund is funded on its own tip or subsidy alone. An
  // exhausted subsidy and no tip is what leaves one unprofitable, and the relayer defers it rather than dropping it.
  { funding: 'exhausted-subsidy', refundTip: 0n, subsidyRequired: true, budget: 0n, executes: false },
])('e2e_l1_operation_refunds ($funding)', ({ refundTip, subsidyRequired, budget, executes }) => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let relayer: RelayerHarness | undefined;
  let relayerAddress: Address;
  const refunds = new Map<RefundKind, BroadcastRefund>();
  const deposits = new Map<DepositName, DepositRefundCandidate>();
  let freezeArchive: ArchiveRef;
  const eligibilityAfterFreeze = new Map<DepositName, DepositRefundEligibility>();
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 4 });
    logger.info('Rollup setup complete');
    const { accounts, aztecNode, deployL1ContractsValues, wallet } = rollupSetup.context;
    const [alice, bob, carol, dave] = accounts;
    const { l1Client, l1ContractAddresses } = deployL1ContractsValues;
    const factory = new PortalFactory(rollupSetup);

    portal = await factory.deployPortal({
      mintAmount: TOTAL_PORTAL_BALANCE,
      subsidyPricing: {
        refundSubsidyStartPriceWei: 0n,
        maxSubsidyPerRefund: MAX_SUBSIDY_PER_REFUND,
      },
      subsidyBudget: budget,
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

    const depositCandidate = async (
      recipient: AztecAddress,
      sharedSecretSalt: Fr,
      { event, receipt }: DepositResult,
    ): Promise<DepositRefundCandidate> => {
      const { secret, instance } = rollupSetup.fundedAccount(recipient);
      return {
        messageKey: event!.messageKey,
        messageLeafIndex: event!.leafIndex,
        l1BlockNumber: receipt!.blockNumber,
        sharedSecretSalt,
        amount: event!.amount,
        recipient: await CompleteAddress.fromSecretKeyAndInstance(secret, instance),
        recipientMasterNullifierHidingKey: (await rollupSetup.refundRecipient(recipient))
          .l2RecipientMasterNullifierHidingKey,
      };
    };
    deposits.set('note deposit', await depositCandidate(alice, noteDepositSecret, noteDeposit));
    deposits.set('frozen deposit', await depositCandidate(carol, frozenDepositSecret, frozenDeposit));
    deposits.set('unprocessed deposit', await depositCandidate(dave, unprocessedDepositSecret, unprocessedDeposit));
    freezeArchive = await resolveFreezeArchive(portal.portal, aztecNode);
    for (const [name, deposit] of deposits) {
      eligibilityAfterFreeze.set(
        name,
        await classifyDepositRefund(portal.portal, rollupSetup.inbox(), aztecNode, deposit, freezeArchive),
      );
    }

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

    const carolRefundRecipient = await rollupSetup.refundRecipient(carol);
    const daveRefundRecipient = await rollupSetup.refundRecipient(dave);
    const executor = await deployOperationExecutor(l1Client);
    // The OperationExecutor collects the tip and the subsidy, then pays the relayer that ran the operation.
    const executorCallFor = (recipient: EthAddress) =>
      plainExecutorCall(portal, recipient, {
        relayerTip: refundTip,
        tipRecipient: executor,
        withdrawalSubsidy: portal.withdrawalSubsidyAddress,
      });
    const requests: Array<{ kind: RefundKind; recipient: EthAddress; calldata: Hex }> = [
      {
        kind: 'frozen notes',
        recipient: frozenNotesRecipient,
        calldata: await buildRefundFrozenNotesPortalCalldata(l1Context, {
          executorCall: executorCallFor(frozenNotesRecipient),
          notesToRefund,
          owner: rollupSetup.passkeyAccount(bob),
          resolveSpendMetadata: portal.resolveSpendMetadata,
        }),
      },
      {
        kind: 'frozen deposit',
        recipient: frozenDepositRecipient,
        calldata: await buildRefundFrozenDepositPortalCalldata(l1Context, {
          executorCall: executorCallFor(frozenDepositRecipient),
          amount: REFUND_AMOUNT,
          sharedSecretSalt: frozenDepositSecret,
          ...carolRefundRecipient,
          messageKey: frozenDeposit.event!.messageKey,
          messageLeafIndex: frozenDeposit.event!.leafIndex,
        }),
      },
      {
        kind: 'unprocessed deposit',
        recipient: unprocessedDepositRecipient,
        calldata: await buildRefundUnprocessedDepositPortalCalldata(l1Context, {
          executorCall: executorCallFor(unprocessedDepositRecipient),
          amount: REFUND_AMOUNT,
          sharedSecretSalt: unprocessedDepositSecret,
          ...daveRefundRecipient,
          messageLeafIndex: unprocessedDeposit.event!.leafIndex,
          inboxSiblingPath: await buildInboxSiblingPath(
            new InboxContract(l1Client, l1ContractAddresses.inboxAddress),
            unprocessedDeposit.event!.leafIndex,
          ),
        }),
      },
    ];
    logger.info('Three refund proofs complete');

    const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: alice });
    const relayerPrivateKey = getL1PrivateKey(9);
    relayerAddress = privateKeyToAccount(relayerPrivateKey).address;
    expect(await portal.token.read.balanceOf([relayerAddress])).toBe(0n);

    // The sequencer and the relayer price their tip on recent blocks. Blocks with no transactions clear the setup
    // transactions from them, so both tip anvil's minimum suggestion, and the relayer pays GAS_PRICE_WEI.
    await setNextL1BaseFee(rollupSetup, 0n, { mine: true });

    relayer = await RelayerHarness.start({
      rollupSetup,
      tempDirPrefix: 'oxide-l1-operation-refunds-',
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
        signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_L1_OPERATION_REFUND_RELAYER_KEY' },
        disableSubmission: false,
        allowUnprofitable: false,
        l1OperationsPollIntervalMs: L1_OPERATIONS_POLL_INTERVAL_MS,
        l1OperationsSubmission: { retryBackoffMs: 1, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
    logger.info('Relayer started');

    for (const item of requests) {
      const operation: BroadcastL1Operation = {
        target: portal.portal.address,
        payoutToken: EthAddress.fromString(portal.token.address),
        calldata: Buffer.from(item.calldata.slice(2), 'hex'),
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
                args: [operation.target.toString(), item.calldata, operation.payoutToken.toString(), 0n, 0n, 0n],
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
      const executionCost = (quote.gasUsed * GAS_PRICE_WEI * FEED_ANSWER) / 10n ** BigInt(FEED_DECIMALS);
      if (subsidyRequired) {
        expect(refundTip).toBeLessThan(executionCost);
      } else {
        expect(refundTip).toBeGreaterThan(executionCost);
      }
      if (executes) {
        expect(quote.result).toBeGreaterThan(refundTip);
        expect(quote.result).toBeGreaterThan(executionCost);
      } else {
        expect(quote.result).toBe(refundTip);
        expect(quote.result).toBeLessThan(executionCost);
      }
      await broadcastL1Operation(broadcaster, operation).send({ from: alice });
      refunds.set(item.kind, { kind: item.kind, operationId, recipient: item.recipient, calldata: item.calldata });
      logger.info(`${item.kind} operation broadcast`);
    }
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await relayer?.stop();
    } finally {
      await rollupSetup?.teardown();
    }
  });

  it('classifies each deposit at the freeze archive, with the nullifier that its refund records', () => {
    expect(Object.fromEntries([...eligibilityAfterFreeze].map(([name, { kind }]) => [name, kind]))).toEqual({
      'note deposit': 'consumed',
      'frozen deposit': 'frozen-deposit',
      'unprocessed deposit': 'unprocessed-deposit',
    });
    for (const kind of ['frozen deposit', 'unprocessed deposit'] as const) {
      const refund = decodeFunctionData({ abi: OxidePortalAbi, data: refunds.get(kind)!.calldata });
      if (refund.functionName !== 'refundFrozenDeposit' && refund.functionName !== 'refundUnprocessedDeposit') {
        throw new Error(`${refund.functionName} is not a deposit refund`);
      }
      expect(refund.args[0].siloedNullifier).toBe(eligibilityAfterFreeze.get(kind)!.nullifier.toString());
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
          if (!executes) {
            return operation?.status === 'pending' && operation.lastReason === 'unprofitable' ? true : undefined;
          }
          return operation?.status === 'executed' ? true : undefined;
        },
        `${kind} L1 operation ${executes ? 'execution' : 'profitability deferral'}`,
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
      expect(await portal.getPublicTokenBalance(refund.recipient)).toBe(executes ? REFUND_AMOUNT - refundTip : 0n);
    },
    TIMEOUT,
  );

  it('classifies a deposit as refunded only after its refund executes', async () => {
    const kinds: Partial<Record<DepositName, DepositRefundKind>> = {};
    for (const [name, deposit] of deposits) {
      kinds[name] = (
        await classifyDepositRefund(
          portal.portal,
          rollupSetup.inbox(),
          rollupSetup.context.aztecNode,
          deposit,
          freezeArchive,
        )
      ).kind;
    }
    expect(kinds).toEqual({
      'note deposit': 'consumed',
      'frozen deposit': executes ? 'refunded' : 'frozen-deposit',
      'unprocessed deposit': executes ? 'refunded' : 'unprocessed-deposit',
    });
  });

  // The nullifier plus the BN254 modulus is a different bytes32, but the same field element. The circuit cannot tell
  // the two apart, and the portal keys a spent refund nullifier by its raw bytes32, so the alias gets past the spent
  // set. The verifier contract refuses a public input at or above the modulus, so the portal accepts only the canonical
  // nullifier. The unprocessed flow runs the verifier before the enclave signature, so the verifier refuses it first.
  (executes ? it : it.skip)(
    'refuses an executed unprocessed deposit refund replayed under its nullifier plus the field modulus',
    async () => {
      const refund = decodeFunctionData({ abi: OxidePortalAbi, data: refunds.get('unprocessed deposit')!.calldata });
      if (refund.functionName !== 'refundUnprocessedDeposit') {
        throw new Error(`${refund.functionName} is not an unprocessed deposit refund`);
      }
      const [args] = refund.args;
      await expect(
        rollupSetup.context.deployL1ContractsValues.l1Client.simulateContract({
          address: portal.portal.address.toString() as Address,
          abi: REPLAY_ABI,
          functionName: 'refundUnprocessedDeposit',
          args: [{ ...args, siloedNullifier: aliasedByTheModulus(args.siloedNullifier) }],
        }),
      ).rejects.toThrow(/ValueGeFieldOrder/);
    },
    TIMEOUT,
  );

  // The executor hands the tip recipient to WithdrawalSubsidy.paySubsidy, which refuses the zero address. There is no
  // sensible payee to guess, so the helper refuses the call instead of the chain refusing it.
  it('refuses a subsidy without a tip recipient', () => {
    expect(() =>
      plainExecutorCall(portal, EthAddress.fromString(relayerAddress), {
        withdrawalSubsidy: portal.withdrawalSubsidyAddress,
      }),
    ).toThrow(/non-zero tip recipient/);
  });

  it('accounts for relayer refund funding', async () => {
    if (!executes) {
      for (const refund of refunds.values()) {
        expect(await relayer!.store.getPendingL1Operation(refund.operationId)).toMatchObject({
          status: 'pending',
          lastReason: 'unprofitable',
          attempts: 0,
        });
      }
      expect(await portal.token.read.balanceOf([relayerAddress])).toBe(0n);
      expect(await portal.token.read.balanceOf([portal.withdrawalSubsidyAddress.toString()])).toBe(budget);
      expect(await portal.getPortalBalance()).toBe(TOTAL_PORTAL_BALANCE);
      return;
    }
    for (const refund of refunds.values()) {
      expect((await relayer!.store.getPendingL1Operation(refund.operationId))?.status).toBe('executed');
    }
    const payout = await portal.token.read.balanceOf([relayerAddress]);
    expect(payout).toBeGreaterThan(3n * refundTip);
    expect(await portal.token.read.balanceOf([portal.withdrawalSubsidyAddress.toString()])).toBe(
      budget - (payout - 3n * refundTip),
    );
    expect(await portal.getPortalBalance()).toBe(0n);
  });
});
