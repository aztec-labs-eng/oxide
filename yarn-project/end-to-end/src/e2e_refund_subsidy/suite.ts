import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxReceipt } from '@aztec-labs/stdlib/tx';

import { PlainWithdrawalSubsidyAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import {
  buildRefundFrozenDepositsCalldata,
  buildRefundFrozenNotesCalldata,
  buildRefundUnprocessedDepositCalldata,
} from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { buildRefundOperation } from '@oxide/oxide-client/refund_operation.js';
import { signMigrationOf } from '@oxide/oxide-client/sign_migration.js';
import type { NullificationEffectData } from '@oxide/oxide-client/token_operations_collector.js';
import { computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { MAX_FROZEN_NOTES_PER_REFUND, MAX_PRIORITY_FEE_WEI } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  GAS_LADDER,
  type GasRung,
  LADDER_ETH_USD,
  type LadderFlow,
  type LadderRelayer,
  closeGate,
  executeAfterRefill,
  executeAtRung,
  expectExecutedOnTheSubsidy,
} from '../test_utils/gas_ladder.js';
import { PINNED_BASE_FEE_TX_FEES, setEthUsdPrice, setNextL1BaseFee } from '../test_utils/l1/gas.js';
import { getL1PrivateKey, getL1RpcUrl, waitForL1 } from '../test_utils/l1/l1.js';
import { FEED_ANSWER } from '../test_utils/l1/price_feed_stub.js';
import { type DepositHandle, type Portal, plainExecutorCall } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from '../test_utils/relayer_harness.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';
import { EXIT_FLOW, type ExitFlow, expectWithdrawalSubsidyWithinGas } from '../test_utils/withdrawal_relayer.js';

const TIMEOUT = 900_000;

const GWEI = 10n ** 9n;
const TOKEN = 10n ** 18n;
/** What each frozen note, frozen deposit and unprocessed deposit holds. */
const ITEM_AMOUNT = 10n * TOKEN;
/** The refund subsidy's start price in production. */
const REFUND_START_PRICE_WEI = parseGwei('0.1');
/** The ladder's subsidy pot and cap: far more than the whole ladder can draw, so neither binds at a rung. */
const LADDER_POT = 10_000n * TOKEN;
/** The subsidy cases' condition, the 5 gwei rung. There the refund tip is far below the relayer's floor. */
const SUBSIDY_CASE_RUNG: GasRung = { name: '5 gwei', baseFeeWei: parseGwei('5'), step: 'hold' };
/** How many transfers one L2 tx makes when it gives the frozen notes to their owner. */
const TRANSFERS_PER_TX = 4;

/** The shapes of refund that a relayer executes: each refund kind, and a frozen-notes refund of the most notes. */
export type RefundShape =
  | 'frozen notes, one note'
  | 'frozen notes, most notes'
  | 'frozen deposit'
  | 'unprocessed deposit';

const FLOW: Record<RefundShape, ExitFlow> = {
  'frozen notes, one note': EXIT_FLOW.frozenNotesRefund,
  'frozen notes, most notes': EXIT_FLOW.frozenNotesRefund,
  'frozen deposit': EXIT_FLOW.frozenDepositsRefund,
  'unprocessed deposit': EXIT_FLOW.unprocessedDepositRefund,
};

const NOTES_PER_REFUND: Partial<Record<RefundShape, number>> = {
  'frozen notes, one note': 1,
  'frozen notes, most notes': MAX_FROZEN_NOTES_PER_REFUND,
};

/**
 * The gas of a relayed refund of each shape on mainnet: the chain gas that `PlainWithdrawalSubsidy.relayedExit.t.sol`
 * measures on mainnet's EVM version for a refund that a code-free EOA sends through the OperationExecutor. The anvil of
 * these suites runs an earlier EVM version that prices the refund verifier lower, so the tip covers more gas here.
 */
const REFUND_GAS: Record<RefundShape, bigint> = {
  'frozen notes, one note': 1_050_175n,
  'frozen notes, most notes': 1_498_455n,
  'frozen deposit': 1_043_745n,
  'unprocessed deposit': 1_038_910n,
};

/**
 * The user's refund tip. It pays the gas of a relayed refund below the subsidy's start price, at the ladder's ETH/USD
 * price, and 20% more, as the wallet's withdrawal tip does for a withdrawal.
 */
function refundTip(shape: RefundShape): bigint {
  return (REFUND_GAS[shape] * REFUND_START_PRICE_WEI * LADDER_ETH_USD * 12n) / 10n;
}

/** The subsidy pays a share wherever the gas price it prices is above its start price. */
function refundSubsidyPaysAt(rung: GasRung): boolean {
  return rung.baseFeeWei + MAX_PRIORITY_FEE_WEI > REFUND_START_PRICE_WEI;
}

type RefundItem =
  | { kind: 'notes'; notes: NullificationEffectData[]; amount: bigint }
  | { kind: 'deposit'; deposit: DepositHandle };

/**
 * A refund gas ladder: a relayer at the production floor executes each refund `shape` at every rung, while the refund
 * subsidy is sufficient (a funded pot whose cap does not bind). The refund's tip is the user's: it pays the gas below
 * the subsidy's start price. With `withSubsidyCases`, the first shape also runs the subsidy case and the refill case.
 */
export function describeRefundSubsidy(
  suiteName: string,
  shapes: RefundShape[],
  { withSubsidyCases }: { withSubsidyCases: boolean },
): void {
  describe(suiteName, () => {
    const logger = getLogger();
    const relayerPrivateKey = getL1PrivateKey(9);
    const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);

    let rollupSetup: RollupSetup;
    let portal: Portal;
    let broadcaster: BroadcasterContract;
    let relayer: RelayerHarness | undefined;
    let ladderRelayer: LadderRelayer;
    const items = new Map<RefundShape, RefundItem[]>();

    jest.setTimeout(TIMEOUT);

    /** How many refunds of `shape` the suite executes: one per rung, and the two subsidy cases for the first shape. */
    const refundsOf = (shape: RefundShape) => GAS_LADDER.length + (withSubsidyCases && shape === shapes[0] ? 2 : 0);

    beforeAll(async () => {
      rollupSetup = await RollupSetup.create({ accounts: { amount: 4 } });
      const { accounts, wallet, deployL1ContractsValues } = rollupSetup.context;
      const [sender, noteOwner, frozenDepositRecipient, unprocessedDepositRecipient] = accounts;
      const { l1Client } = deployL1ContractsValues;

      const noteShapes = shapes.filter(shape => NOTES_PER_REFUND[shape] !== undefined);
      const noteCount = noteShapes.reduce((sum, shape) => sum + refundsOf(shape) * NOTES_PER_REFUND[shape]!, 0);
      const frozenDepositCount = shapes.includes('frozen deposit') ? refundsOf('frozen deposit') : 0;
      const unprocessedDepositCount = shapes.includes('unprocessed deposit') ? refundsOf('unprocessed deposit') : 0;

      portal = await new PortalFactory(rollupSetup).deployPortal({
        mintAmount: BigInt(noteCount + frozenDepositCount + unprocessedDepositCount) * ITEM_AMOUNT,
        subsidyPricing: { refundSubsidyStartPriceWei: REFUND_START_PRICE_WEI, maxSubsidyPerRefund: LADDER_POT },
        subsidyBudget: LADDER_POT,
      });

      logger.info(`Depositing ${noteCount} notes and ${frozenDepositCount} frozen deposits`);
      const noteDeposits: DepositHandle[] = [];
      for (let i = 0; i < noteCount; i++) {
        noteDeposits.push(await portal.depositFor(sender, ITEM_AMOUNT));
      }
      const frozenDeposits: DepositHandle[] = [];
      for (let i = 0; i < frozenDepositCount; i++) {
        frozenDeposits.push(await portal.depositFor(frozenDepositRecipient, ITEM_AMOUNT));
      }
      const absorbed = [...noteDeposits, ...frozenDeposits];
      if (absorbed.length > 0) {
        await rollupSetup.makeInboxMessageConsumable(...absorbed.map(deposit => deposit.messageKey));
      }

      // Each transfer is proven before the next one, so the sender's note tags are final and stay within the tagging
      // window of its wallet. The last proven transfer is the anchor.
      logger.info('Giving the notes to their owner and proving each transfer');
      let anchor: TxReceipt | undefined;
      for (let i = 0; i < noteDeposits.length; i += TRANSFERS_PER_TX) {
        const chunk = noteDeposits.slice(i, i + TRANSFERS_PER_TX);
        for (const deposit of chunk) {
          await portal.store(deposit);
          portal.transferOps(sender, noteOwner, ITEM_AMOUNT);
        }
        ({ receipt: anchor } = await portal.submit(sender));
        await rollupSetup.waitForReceiptProven(anchor);
      }
      if (!anchor) {
        await rollupSetup.advanceAndProveEpoch();
      }

      logger.info(`Depositing ${unprocessedDepositCount} unprocessed deposits`);
      const unprocessedDeposits: DepositHandle[] = [];
      for (let i = 0; i < unprocessedDepositCount; i++) {
        unprocessedDeposits.push(await portal.depositFor(unprocessedDepositRecipient, ITEM_AMOUNT));
      }
      if (unprocessedDeposits.length > 0) {
        await rollupSetup.makeInboxMessageConsumable(...unprocessedDeposits.map(deposit => deposit.messageKey));
      }

      // A live portal holds other users' funds, so no refund empties it. A refund that empties the portal earns a gas
      // refund for the cleared balance, which the subsidy does not subtract.
      await waitForL1(l1Client, await portal.token.write.mint([portal.portal.address.toString(), ITEM_AMOUNT]));
      await portal.freeze();

      if (noteShapes.length > 0) {
        const notes = await portal.refundableFrozenNotes(noteOwner);
        expect(notes).toHaveLength(noteCount);
        let next = 0;
        for (const shape of noteShapes) {
          const refunds: RefundItem[] = [];
          for (let i = 0; i < refundsOf(shape); i++) {
            const slice = notes.slice(next, next + NOTES_PER_REFUND[shape]!);
            next += slice.length;
            refunds.push({
              kind: 'notes',
              notes: slice,
              amount: slice.reduce((sum, n) => sum + n.amount.toBigInt(), 0n),
            });
          }
          items.set(shape, refunds);
        }
      }
      if (frozenDepositCount > 0) {
        items.set(
          'frozen deposit',
          frozenDeposits.map(deposit => ({ kind: 'deposit', deposit })),
        );
      }
      if (unprocessedDepositCount > 0) {
        items.set(
          'unprocessed deposit',
          unprocessedDeposits.map(deposit => ({ kind: 'deposit', deposit })),
        );
      }

      ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: sender }));
      await closeGate(rollupSetup);
      relayer = await RelayerHarness.start({
        rollupSetup,
        tempDirPrefix: 'oxide-relayer-refund-subsidy-e2e-',
        relayerPrivateKey,
        teeSigner: portal.signer,
        deployment: relayerDeploymentFor(portal, rollupSetup, {
          broadcaster: broadcaster.address.toString(),
          operationExecutor: portal.operationExecutorAddress.toString(),
        }),
        config: {
          readL1RpcUrl: getL1RpcUrl(rollupSetup),
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_REFUND_SUBSIDY_RELAYER_KEY' },
          disableSubmission: false,
          // The production profit policy: the refund tip and the subsidy have to cover the relayer's own gas.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 2_000,
          l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
        },
      });
      const harness = relayer;
      ladderRelayer = {
        relayer: relayerAddress,
        executor: portal.operationExecutorAddress,
        store: harness.store,
        waitForDecision: (operationId, options) => harness.waitForDecision(operationId, options),
      };
      // A relayer that already holds the token, so no relayer transaction writes the relayer's first balance.
      await waitForL1(l1Client, await portal.token.write.mint([relayerAddress.toString() as Address, 1n]));

      // The deploys pay tips of about 50 gwei. Blocks with no tips bring the relayer's and the sequencer's tip back to
      // 1 gwei, as on a quiet mainnet.
      await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
    }, TIMEOUT);

    afterAll(async () => {
      try {
        await relayer?.stop();
        await setEthUsdPrice(rollupSetup, FEED_ANSWER);
      } finally {
        await rollupSetup?.teardown();
      }
    });

    // The gate defers every refund between rungs. A failed rung's refund stays pending, and a later rung can execute it
    // too, so each rung finds its relayer transaction by its own recipient.
    afterEach(() => closeGate(rollupSetup));

    /** The portal calldata of a refund of `item` to `recipient`, which tips the OperationExecutor `tip`. */
    const refundCalldata = async (shape: RefundShape, item: RefundItem, recipient: EthAddress, tip: bigint) => {
      const { accounts, aztecNode } = rollupSetup.context;
      const [, noteOwner, frozenDepositRecipient, unprocessedDepositRecipient] = accounts;
      const l1Context = {
        portal: portal.portal,
        chain: aztecNode,
        signer: portal.signer,
        l2Token: portal.contract.address,
      };
      const executorCall = plainExecutorCall(portal, recipient, {
        relayerTip: tip,
        tipRecipient: portal.operationExecutorAddress,
      });
      if (item.kind === 'notes') {
        const owner = rollupSetup.passkeyAccount(noteOwner);
        return await buildRefundFrozenNotesCalldata(l1Context, {
          executorCall,
          notesToRefund: item.notes,
          owner,
          resolveSpendMetadata: portal.resolveSpendMetadata,
          migrationSignature: await signMigrationOf(owner, executorCall),
        });
      }
      const { deposit } = item;
      if (shape === 'frozen deposit') {
        const refundRecipient = await rollupSetup.refundRecipient(frozenDepositRecipient);
        return await buildRefundFrozenDepositsCalldata(l1Context, {
          executorCall,
          ...refundRecipient,
          deposits: [
            {
              amount: deposit.amount,
              sharedSecretSalt: deposit.sharedSecretSalt,
              messageKey: deposit.messageKey,
              messageLeafIndex: deposit.messageLeafIndex,
            },
          ],
          migrationSignature: await signMigrationOf(refundRecipient.l2Recipient, executorCall),
        });
      }
      const refundRecipient = await rollupSetup.refundRecipient(unprocessedDepositRecipient);
      return await buildRefundUnprocessedDepositCalldata(l1Context, {
        executorCall,
        amount: deposit.amount,
        sharedSecretSalt: deposit.sharedSecretSalt,
        ...refundRecipient,
        messageLeafIndex: deposit.messageLeafIndex,
        migrationSignature: await signMigrationOf(refundRecipient.l2Recipient, executorCall),
      });
    };

    /**
     * A refund of `shape` that tips the relayer the user's refund tip. Each one pays a new recipient, which finds its
     * relayer transaction.
     */
    const refundFlow = (shape: RefundShape): LadderFlow => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const tip = refundTip(shape);
      return {
        name: `${shape} refund`,
        token: portal.token.address,
        share: tip,
        subsidy: portal.withdrawalSubsidyAddress,
        potBalance: () => portal.getPublicTokenBalance(portal.withdrawalSubsidyAddress),
        subsidyPaysAt: refundSubsidyPaysAt,
        prepare: async () => {
          const item = items.get(shape)!.shift()!;
          const amount = item.kind === 'notes' ? item.amount : item.deposit.amount;
          const recipient = EthAddress.random();
          const calldata = await refundCalldata(shape, item, recipient, tip);
          const operation = buildRefundOperation(
            {
              portal: portal.portal.address,
              withdrawalSubsidy: portal.withdrawalSubsidyAddress,
              payoutToken: EthAddress.fromString(portal.token.address),
            },
            calldata,
          );
          const operationId = computeL1OperationId(operation);
          await broadcastL1Operation(broadcaster, operation).send({ from: rollupSetup.context.accounts[0] });
          // The relayer evaluates an immediate operation in the poll cycle that discovers it. A rung opens the gate only
          // after the gate has deferred the refund, so no relayer transaction lands from the cycle that discovered
          // it.
          await relayer!.waitForOperation(
            operationId,
            row => row.status === 'pending' && row.lastReason === 'unprofitable',
          );
          return {
            operationId,
            relayerTransactionHash: async () => {
              const [paid] = await l1Client.getContractEvents({
                address: portal.token.address,
                abi: TestERC20Abi,
                eventName: 'Transfer',
                args: { to: recipient.toString() as Address },
                fromBlock: 0n,
              });
              expect(paid.args.value).toBe(amount - tip);
              return paid.transactionHash as Hex;
            },
          };
        },
        expectSubsidyBound: (relayerTx, ethUsdAnswer) =>
          expectWithdrawalSubsidyWithinGas(l1Client, portal, relayerTx, ethUsdAnswer, FLOW[shape]),
      };
    };

    // The withdrawal subsidy prices a refund at one fixed gas figure, which is below the gas of every refund, so the
    // subsidy underpays the refund and each case where it carries the payout is red until the subsidy meters the
    // refund. `it.failing` passes while a case fails.
    if (withSubsidyCases) {
      // The refund tip is below the relayer's floor, and the subsidy lifts the payout over it. The relayer executes the
      // refund only if it counts the subsidy in the payout it quotes.
      it.failing(`${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`, async () => {
        const relayerTx = await executeAtRung(rollupSetup, ladderRelayer, refundFlow(shapes[0]), SUBSIDY_CASE_RUNG);
        expectExecutedOnTheSubsidy(relayerTx, refundTip(shapes[0]));
      });
    }

    for (const shape of shapes) {
      for (const rung of GAS_LADDER) {
        // At 0.02 gwei the refund tip, which pays the refund gas at 0.12 gwei, covers the relayer's gas, so the case
        // passes on the fixed gas figure.
        (rung.belowSubsidyRange ? it : it.failing)(
          `${rung.name}: a profitable relayer executes the ${shape} refund`,
          async () => {
            await executeAtRung(rollupSetup, ladderRelayer, refundFlow(shape), rung);
          },
        );
      }
    }

    if (withSubsidyCases) {
      // It empties the pot, so it runs after the rungs.
      it.failing(
        `${SUBSIDY_CASE_RUNG.name}: the relayer defers on an empty pot and executes once the pot is funded`,
        async () => {
          const { l1Client } = rollupSetup.context.deployL1ContractsValues;
          const relayerTx = await executeAfterRefill(
            rollupSetup,
            ladderRelayer,
            refundFlow(shapes[0]),
            SUBSIDY_CASE_RUNG,
            {
              emptyPot: async () => {
                await waitForL1(
                  l1Client,
                  await l1Client.writeContract({
                    address: portal.withdrawalSubsidyAddress.toString() as Address,
                    abi: PlainWithdrawalSubsidyAbi,
                    functionName: 'defund',
                  }),
                );
              },
              refillPot: async () => {
                await waitForL1(
                  l1Client,
                  await portal.token.write.mint(
                    [portal.withdrawalSubsidyAddress.toString(), LADDER_POT],
                    PINNED_BASE_FEE_TX_FEES,
                  ),
                );
              },
            },
          );
          expectExecutedOnTheSubsidy(relayerTx, refundTip(shapes[0]));
        },
      );
    }
  });
}
