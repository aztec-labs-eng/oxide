import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxReceipt } from '@aztec-labs/stdlib/tx';

import { deployOperationExecutor } from '@oxide/l1-contracts';
import { MigrationSubsidyAbi } from '@oxide/l1-contracts/artifacts.js';
import { MigrationFlow, findMigrationExecution } from '@oxide/l1-contracts/migration.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import {
  buildRefundFrozenDepositCalldata,
  buildRefundFrozenNotesCalldata,
  buildRefundUnprocessedDepositCalldata,
} from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { buildMigrationOperation } from '@oxide/oxide-client/migration_operation.js';
import type { NullificationEffectData } from '@oxide/oxide-client/token_operations_collector.js';
import type { ExecutorCall } from '@oxide/oxide-lib/executor.js';
import { computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { buildMigrationExecutorCall } from '@oxide/oxide-lib/migration_executor.js';
import { MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type PublicClient, createPublicClient, http, parseGwei } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  GAS_LADDER,
  type GasRung,
  LADDER_ETH_USD,
  type LadderFlow,
  type LadderRelayer,
  closeGate,
  executeAfterDeferral,
  executeAtRung,
  expectExecutedOnTheSubsidy,
} from '../test_utils/gas_ladder.js';
import {
  type DirectMigration,
  type MigrationSubsidyConfig,
  deployDirectMigration,
  expectPricedGasWithinReceipt,
  setMigrationSubsidyConfig,
  subsidyBalance,
  subsidyPaymentIn,
} from '../test_utils/inter_rollup/direct_migration.js';
import {
  PINNED_BASE_FEE_TX_FEES,
  RELAYER_QUIET_PRIORITY_FEE_PER_GAS,
  setEthUsdPrice,
  setNextL1BaseFee,
} from '../test_utils/l1/gas.js';
import { getL1PrivateKey, getL1RpcUrl, waitForL1 } from '../test_utils/l1/l1.js';
import { FEED_ANSWER, feedAnswer } from '../test_utils/l1/price_feed_stub.js';
import { type RelayerTransaction, gasCostInDAI } from '../test_utils/l1/relayer_transaction.js';
import type { DepositHandle, Portal } from '../test_utils/portal/portal.js';
import { PortalFactory, deployTestToken } from '../test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from '../test_utils/relayer_harness.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 900_000;

const GWEI = 10n ** 9n;
const TOKEN = 10n ** 18n;
/** What each frozen note, frozen deposit and unprocessed deposit holds. */
const ITEM_AMOUNT = 10n * TOKEN;
/** How many transfers one L2 tx makes when it gives the frozen notes to their owner. */
const TRANSFERS_PER_TX = 4;

/**
 * The config that we plan for the migration subsidy in production. The profit and the floor are the recommended
 * values of the migration subsidy README. The cap is the most gas that the subsidy prices for a refund, at the
 * {@link LIVENESS_TARGET}, plus the profit: about 157 DAI, rounded up.
 */
const PLANNED_CONFIG: MigrationSubsidyConfig = {
  targetRelayerProfit: TOKEN / 10n,
  maxSubsidyPerOperation: 160n * TOKEN,
  minMigratedAmount: TOKEN,
};
/** The subsidy's pot: more than 6 times what a whole suite draws at the cap, so the pot never binds. */
const SUBSIDY_POT = 10_000n * TOKEN;
/**
 * A cap below the gas cost of each refund at the liveness target. On mainnet it keeps a 10-note refund live only to
 * about 5.9 gwei at 3,000 USD/ETH.
 */
const LOW_CAP = 50n * TOKEN;

/**
 * The gas price up to which a relayer must stay live: 16.7 gwei at 3,000 USD/ETH. The subsidy prices the gas at the
 * relayer transaction's gas price, so this is the base fee plus the relayer's tip.
 */
const LIVENESS_TARGET = { gasPriceWei: parseGwei('16.7'), ethUsd: 3_000n };

/**
 * The rung whose gas costs at least as much in USD as `gasPriceWei` at `ethUsd`. The ladder runs at
 * {@link LADDER_ETH_USD}, so the rung has the gas price that costs the same at that price, rounded up. The relayer bids
 * the quiet tip, so the base fee is that gas price less the tip.
 */
function rungAtGasPrice(name: string, { gasPriceWei, ethUsd }: { gasPriceWei: bigint; ethUsd: bigint }): GasRung {
  const ladderGasPriceWei = (gasPriceWei * ethUsd + LADDER_ETH_USD - 1n) / LADDER_ETH_USD;
  return { name, baseFeeWei: ladderGasPriceWei - RELAYER_QUIET_PRIORITY_FEE_PER_GAS, step: 'hold' };
}

/** The liveness target as a rung. The planned config must keep every refund live there. */
const LIVENESS_RUNG = rungAtGasPrice('16.7 gwei at 3,000 USD/ETH, the liveness target', LIVENESS_TARGET);
/**
 * Twice the liveness target. There the gas of a 10-note refund costs more than the planned cap, and the profit does not
 * cover the gas that the subsidy prices below the gas that the relayer covers.
 */
const ABOVE_TARGET_RUNG = rungAtGasPrice('33.4 gwei at 3,000 USD/ETH', {
  gasPriceWei: 2n * LIVENESS_TARGET.gasPriceWei,
  ethUsd: LIVENESS_TARGET.ethUsd,
});
/** The rungs of every shape: the gas ladder, and the liveness target. */
const RUNGS = [...GAS_LADDER, LIVENESS_RUNG];

/**
 * Expects `relayerTx` to have paid at least the gas price of the liveness target, at {@link LADDER_ETH_USD}. The base
 * fee is pinned on each block, but a block that comes very soon after the block before it keeps the base fee that
 * EIP-1559 gives it. Thus this check reads the gas price from the receipt.
 */
function expectAtLivenessTarget(relayerTx: RelayerTransaction): void {
  const { gasPriceWei, ethUsd } = LIVENESS_TARGET;
  expect(relayerTx.receipt.effectiveGasPrice * LADDER_ETH_USD).toBeGreaterThanOrEqual(gasPriceWei * ethUsd);
}

/** The gas cost of `gas` at the gas price of `rung`, in DAI at {@link LADDER_ETH_USD}. */
function gasCostAt(rung: GasRung, gas: bigint): bigint {
  return gasCostInDAI(gas, rung.baseFeeWei + RELAYER_QUIET_PRIORITY_FEE_PER_GAS, feedAnswer(LADDER_ETH_USD));
}

/** The shapes of refund that a migration runs: each refund kind, and a frozen-notes refund of the most notes. */
export type MigrationShape =
  | 'frozen notes, one note'
  | 'frozen notes, most notes'
  | 'frozen deposit'
  | 'unprocessed deposit';

const FLOW: Record<MigrationShape, MigrationFlow> = {
  'frozen notes, one note': MigrationFlow.FrozenNotesRefund,
  'frozen notes, most notes': MigrationFlow.FrozenNotesRefund,
  'frozen deposit': MigrationFlow.FrozenDepositRefund,
  'unprocessed deposit': MigrationFlow.UnprocessedDepositRefund,
};

const NOTES_PER_REFUND: Partial<Record<MigrationShape, number>> = {
  'frozen notes, one note': 1,
  'frozen notes, most notes': MAX_FROZEN_NOTES_PER_REFUND,
};

/** The shape that the cap cases run: the refund of the most gas. */
const CAP_CASE_SHAPE: MigrationShape = 'frozen notes, most notes';

type RefundItem =
  | { kind: 'notes'; notes: NullificationEffectData[]; amount: bigint }
  | { kind: 'deposit'; deposit: DepositHandle };

/**
 * A migration gas ladder: a relayer at the production floor runs each direct migration `shape` at every rung, and the
 * migration subsidy alone pays it. Each migration is a refund of a frozen source portal that names the
 * `MigrationExecutor`, with a tip of 0, and the executor deposits the amount into a destination portal of the same
 * underlying. The subsidy has the planned production config, so the rungs include the liveness target.
 *
 * The source and the destination are two portals on one rollup. The freeze makes the rollup non-canonical, and the
 * destination still takes deposits, because a portal deposit reads only its own freeze.
 *
 * - `payoutToken`: `asset` pays the relayer in the migrated asset, as DAI pays for DAI. `separate` pays in another token,
 *   as DAI pays for sUSDS.
 * - `withCapCases`: also run the cases that show where the relayer stops, with a 10-note refund. Above the liveness
 *   target the relayer defers the migration, and runs it when the gas price falls to the target. At the target, a lower
 *   cap makes the relayer defer the migration, and the relayer runs it when the owner raises the cap.
 */
export function describeMigrationSubsidy(
  suiteName: string,
  shapes: MigrationShape[],
  { payoutToken, withCapCases }: { payoutToken: 'asset' | 'separate'; withCapCases: boolean },
): void {
  describe(suiteName, () => {
    const logger = getLogger();
    const relayerPrivateKey = getL1PrivateKey(9);
    const relayerAddress = EthAddress.fromString(privateKeyToAccount(relayerPrivateKey).address);

    let rollupSetup: RollupSetup;
    let publicClient: PublicClient;
    let source: Portal;
    let migration: DirectMigration;
    let operationExecutor: EthAddress;
    let broadcaster: BroadcasterContract;
    let relayer: RelayerHarness | undefined;
    let ladderRelayer: LadderRelayer;
    const items = new Map<MigrationShape, RefundItem[]>();

    jest.setTimeout(TIMEOUT);

    /** How many migrations of `shape` the suite runs: one per rung, and the two cap cases for the cap case shape. */
    const refundsOf = (shape: MigrationShape) => RUNGS.length + (withCapCases && shape === CAP_CASE_SHAPE ? 2 : 0);

    beforeAll(async () => {
      rollupSetup = await RollupSetup.create({ accounts: { amount: 4 } });
      const { accounts, wallet, deployL1ContractsValues } = rollupSetup.context;
      const [sender, noteOwner, frozenDepositRecipient, unprocessedDepositRecipient] = accounts;
      const { l1Client } = deployL1ContractsValues;
      publicClient = createPublicClient({ transport: http(getL1RpcUrl(rollupSetup)) });

      const noteShapes = shapes.filter(shape => NOTES_PER_REFUND[shape] !== undefined);
      const noteCount = noteShapes.reduce((sum, shape) => sum + refundsOf(shape) * NOTES_PER_REFUND[shape]!, 0);
      const frozenDepositCount = shapes.includes('frozen deposit') ? refundsOf('frozen deposit') : 0;
      const unprocessedDepositCount = shapes.includes('unprocessed deposit') ? refundsOf('unprocessed deposit') : 0;

      // The destination is a portal of a new version with the same underlying, as the next deployment is.
      const factory = new PortalFactory(rollupSetup);
      source = await factory.deployPortal({
        mintAmount: BigInt(noteCount + frozenDepositCount + unprocessedDepositCount) * ITEM_AMOUNT,
      });
      const destination = await factory.deployPortal({ token: source.token });
      const payout =
        payoutToken === 'asset' ? source.token : await deployTestToken(l1Client, { name: 'Dai', symbol: 'DAI' });

      logger.info(`Depositing ${noteCount} notes and ${frozenDepositCount} frozen deposits`);
      const noteDeposits: DepositHandle[] = [];
      for (let i = 0; i < noteCount; i++) {
        noteDeposits.push(await source.depositFor(sender, ITEM_AMOUNT));
      }
      const frozenDeposits: DepositHandle[] = [];
      for (let i = 0; i < frozenDepositCount; i++) {
        frozenDeposits.push(await source.depositFor(frozenDepositRecipient, ITEM_AMOUNT));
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
          await source.store(deposit);
          source.transferOps(sender, noteOwner, ITEM_AMOUNT);
        }
        ({ receipt: anchor } = await source.submit(sender));
        await rollupSetup.waitForReceiptProven(anchor);
      }
      if (!anchor) {
        await rollupSetup.advanceAndProveEpoch();
      }

      logger.info(`Depositing ${unprocessedDepositCount} unprocessed deposits`);
      const unprocessedDeposits: DepositHandle[] = [];
      for (let i = 0; i < unprocessedDepositCount; i++) {
        unprocessedDeposits.push(await source.depositFor(unprocessedDepositRecipient, ITEM_AMOUNT));
      }
      if (unprocessedDeposits.length > 0) {
        await rollupSetup.makeInboxMessageConsumable(...unprocessedDeposits.map(deposit => deposit.messageKey));
      }

      // The destination deploys the migration executor before the freeze, as in production.
      operationExecutor = await deployOperationExecutor(l1Client);
      migration = await deployDirectMigration(rollupSetup, publicClient, {
        sourcePortal: source.portal.address.toString() as Address,
        destinationPortal: destination.portal.address.toString() as Address,
        payoutToken: payout.address,
        operationExecutor: operationExecutor.toString() as Address,
        config: PLANNED_CONFIG,
        funding: SUBSIDY_POT,
      });
      expect(await subsidyBalance(publicClient, migration)).toBe(SUBSIDY_POT);

      // A live portal holds other users' funds, so no refund empties it. A refund that empties the portal earns a gas
      // refund for the cleared balance, which the subsidy does not subtract.
      await waitForL1(l1Client, await source.token.write.mint([source.portal.address.toString(), ITEM_AMOUNT]));
      await source.freeze();

      if (noteShapes.length > 0) {
        const notes = await source.refundableFrozenNotes(noteOwner);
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
        tempDirPrefix: 'oxide-relayer-migration-subsidy-e2e-',
        relayerPrivateKey,
        teeSigner: destination.signer,
        deployment: relayerDeploymentFor(destination, rollupSetup, {
          broadcaster: broadcaster.address.toString(),
          operationExecutor: operationExecutor.toString(),
        }),
        config: {
          readL1RpcUrl: getL1RpcUrl(rollupSetup),
          flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
          modes: ['l1-operations'],
          signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_MIGRATION_SUBSIDY_RELAYER_KEY' },
          disableSubmission: false,
          // The production profit policy: the subsidy alone has to cover the relayer's own gas.
          allowUnprofitable: false,
          l1OperationsPollIntervalMs: 2_000,
          l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
          // The relayer accepts only the destination's token, unless its config names the payout tokens. A named list
          // must also hold the destination's token, or the relayer does not serve the destination.
          ...(payoutToken === 'separate'
            ? { l1OperationsPayoutTokens: [source.token.address, payout.address].map(t => EthAddress.fromString(t)) }
            : {}),
        },
      });
      const harness = relayer;
      ladderRelayer = {
        relayer: relayerAddress,
        executor: operationExecutor,
        store: harness.store,
        waitForDecision: (operationId, options) => harness.waitForDecision(operationId, options),
      };
      // A relayer that already holds the payout token, so no relayer transaction writes the relayer's first balance.
      await waitForL1(l1Client, await payout.write.mint([relayerAddress.toString() as Address, 1n]));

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

    // The gate defers every migration between rungs. A failed rung's migration stays pending, and a later rung can run
    // it too, so each rung finds its relayer transaction by its own recipient commitment.
    afterEach(() => closeGate(rollupSetup));

    /** The source portal calldata of a refund of `item` through `executorCall`. */
    const refundCalldata = async (shape: MigrationShape, item: RefundItem, executorCall: ExecutorCall) => {
      const { accounts } = rollupSetup.context;
      const [, noteOwner, frozenDepositRecipient, unprocessedDepositRecipient] = accounts;
      const l1Context = source.l1Context();
      if (item.kind === 'notes') {
        return await buildRefundFrozenNotesCalldata(l1Context, {
          executorCall,
          notesToRefund: item.notes,
          owner: rollupSetup.passkeyAccount(noteOwner),
          resolveSpendMetadata: source.resolveSpendMetadata,
        });
      }
      const { deposit } = item;
      if (shape === 'frozen deposit') {
        return await buildRefundFrozenDepositCalldata(l1Context, {
          executorCall,
          amount: deposit.amount,
          sharedSecretSalt: deposit.sharedSecretSalt,
          ...(await rollupSetup.refundRecipient(frozenDepositRecipient)),
          messageKey: deposit.messageKey,
          messageLeafIndex: deposit.messageLeafIndex,
        });
      }
      return await buildRefundUnprocessedDepositCalldata(l1Context, {
        executorCall,
        amount: deposit.amount,
        sharedSecretSalt: deposit.sharedSecretSalt,
        ...(await rollupSetup.refundRecipient(unprocessedDepositRecipient)),
        messageLeafIndex: deposit.messageLeafIndex,
      });
    };

    /**
     * A direct migration of `shape`, as a wallet builds it: a refund that names the migration executor with a tip of 0,
     * in an L1 operation that targets the subsidy. Each one deposits under a new recipient commitment, which finds its
     * relayer transaction.
     */
    const migrationFlow = (shape: MigrationShape): LadderFlow => ({
      name: `${shape} migration`,
      token: migration.payoutToken,
      share: 0n,
      subsidy: EthAddress.fromString(migration.subsidy),
      potBalance: () => subsidyBalance(publicClient, migration),
      // The migration subsidy has no start price: it pays for the gas at every gas price.
      subsidyPaysAt: () => true,
      prepare: async () => {
        const item = items.get(shape)!.shift()!;
        const amount = item.kind === 'notes' ? item.amount : item.deposit.amount;
        const recipientCommitment = Fr.random();
        const calldata = await refundCalldata(
          shape,
          item,
          buildMigrationExecutorCall({ executor: EthAddress.fromString(migration.executor), recipientCommitment }),
        );
        const operation = buildMigrationOperation({
          subsidy: EthAddress.fromString(migration.subsidy),
          payoutToken: EthAddress.fromString(migration.payoutToken),
          calldata,
        });
        const operationId = computeL1OperationId(operation);
        await broadcastL1Operation(broadcaster, operation).send({ from: rollupSetup.context.accounts[0] });
        // The relayer evaluates an immediate operation in the poll cycle that discovers it. A rung opens the gate only
        // after the gate has deferred the migration, so no relayer transaction lands from the cycle that discovered
        // it.
        await relayer!.waitForOperation(
          operationId,
          row => row.status === 'pending' && row.lastReason === 'unprofitable',
        );
        return {
          operationId,
          relayerTransactionHash: async () => {
            const execution = await findMigrationExecution(
              publicClient,
              migration.executor,
              recipientCommitment.toString(),
              0n,
            );
            // The executor deposited the whole amount into the destination portal.
            expect(execution).toMatchObject({ flow: FLOW[shape], migrated: amount, relayerTip: 0n });
            return execution!.txHash;
          },
        };
      },
      expectSubsidyBound: async relayerTx => {
        const { transactionHash, blockNumber } = relayerTx.receipt;
        const payment = await subsidyPaymentIn(publicClient, migration, {
          operationExecutor: operationExecutor.toString() as Address,
          priceFeed: rollupSetup.priceFeed.toString() as Address,
          txHash: transactionHash,
        });
        logger.info(
          `migration-gas-ladder shape=${shape} gasUsed=${payment.gasUsed} priced=${payment.pricedGas} ` +
            `delta=${payment.pricedGas - payment.gasUsed} newInboxBucket=${payment.openedInboxBucket} ` +
            `subsidy=${payment.amount} tx=${transactionHash}`,
        );
        expect(payment.amount).toBe(relayerTx.subsidyPaid);
        expectPricedGasWithinReceipt(payment);
        // The pot paid the subsidy share, and nothing else left the pot in the block.
        const potBefore = await subsidyBalance(publicClient, migration, blockNumber - 1n);
        expect(potBefore - (await subsidyBalance(publicClient, migration, blockNumber))).toBe(payment.amount);
      },
    });

    for (const shape of shapes) {
      for (const rung of RUNGS) {
        it(`${rung.name}: a profitable relayer runs the ${shape} migration on the subsidy alone`, async () => {
          const relayerTx = await executeAtRung(rollupSetup, ladderRelayer, migrationFlow(shape), rung);
          expectExecutedOnTheSubsidy(relayerTx, 0n);
          if (rung === LIVENESS_RUNG) {
            expectAtLivenessTarget(relayerTx);
          }
        });
      }
    }

    if (withCapCases) {
      // The liveness rung shows the cap for the refunds of this suite only. An honest refund can use more gas, for
      // example an unprocessed-deposit refund of the old portal with a deeper Inbox path. The subsidy prices at most the
      // ceiling of the flow, plus the gas of a relayer that holds no payout token. A cap above that gas cost at the
      // target never binds there.
      it('the planned cap covers the most gas that the subsidy prices for a migration at the liveness target', async () => {
        const subsidy = { address: migration.subsidy, abi: MigrationSubsidyAbi } as const;
        const ceilings = await Promise.all(
          Object.values(MigrationFlow).map(flow =>
            publicClient.readContract({ ...subsidy, functionName: 'migrationGasCeiling', args: [flow] }),
          ),
        );
        const maxPricedGas = ceilings.reduce((max, ceiling) => (ceiling > max ? ceiling : max), 0n);
        const freshBalanceGas = await publicClient.readContract({ ...subsidy, functionName: 'FRESH_BALANCE_GAS' });
        const { gasPriceWei, ethUsd } = LIVENESS_TARGET;
        const maxPayment =
          gasCostInDAI(maxPricedGas + freshBalanceGas, gasPriceWei, feedAnswer(ethUsd)) +
          PLANNED_CONFIG.targetRelayerProfit;
        logger.info(
          `The subsidy pays at most ${maxPayment} at the liveness target, and the planned cap is ` +
            `${PLANNED_CONFIG.maxSubsidyPerOperation}`,
        );
        expect(PLANNED_CONFIG.maxSubsidyPerOperation).toBeGreaterThanOrEqual(maxPayment);
      });

      // With the planned config, the cap and the profit stop a 10-note refund at almost the same gas price, just above
      // the liveness target. Thus above the target the relayer defers for the two reasons, and no rung stops it on the
      // cap alone. The next case isolates the cap at the target.
      it(`${ABOVE_TARGET_RUNG.name}: the relayer defers the ${CAP_CASE_SHAPE} migration, and runs it once the gas price falls to the liveness target`, async () => {
        const flow = migrationFlow(CAP_CASE_SHAPE);
        const relayerTx = await executeAfterDeferral(rollupSetup, ladderRelayer, flow, ABOVE_TARGET_RUNG, {
          executeAt: LIVENESS_RUNG,
        });
        expectExecutedOnTheSubsidy(relayerTx, 0n);
        expectAtLivenessTarget(relayerTx);
        // Above the target, the gas of this migration costs more than the cap, so no payout can cover it.
        expect(gasCostAt(ABOVE_TARGET_RUNG, relayerTx.receipt.gasUsed)).toBeGreaterThan(
          PLANNED_CONFIG.maxSubsidyPerOperation,
        );
      });

      // Only the cap changes: the gas price, the ETH/USD price and the profit stay the same.
      it(`${LIVENESS_RUNG.name}: a lower cap stops the relayer, and it runs the ${CAP_CASE_SHAPE} migration once the owner raises the cap`, async () => {
        const { l1Client } = rollupSetup.context.deployL1ContractsValues;
        const setCap = (maxSubsidyPerOperation: bigint) =>
          setMigrationSubsidyConfig(
            l1Client,
            migration.subsidy,
            { ...PLANNED_CONFIG, maxSubsidyPerOperation },
            PINNED_BASE_FEE_TX_FEES,
          );
        const flow = migrationFlow(CAP_CASE_SHAPE);
        const relayerTx = await executeAfterDeferral(rollupSetup, ladderRelayer, flow, LIVENESS_RUNG, {
          defer: () => setCap(LOW_CAP),
          lift: () => setCap(PLANNED_CONFIG.maxSubsidyPerOperation),
        });
        expectExecutedOnTheSubsidy(relayerTx, 0n);
        expectAtLivenessTarget(relayerTx);
        // At the liveness target, the gas of this migration costs more than the lower cap, so no payout can cover it.
        expect(gasCostAt(LIVENESS_RUNG, relayerTx.receipt.gasUsed)).toBeGreaterThan(LOW_CAP);
      });
    }
  });
}
