import { OutboxAbi } from '@aztec-foundation/l1-artifacts/OutboxAbi';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';

import { StablecoinWithdrawalSubsidyAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, getContract, parseEventLogs, parseGwei } from 'viem';

import {
  GAS_LADDER,
  type GasRung,
  LADDER_ETH_USD,
  type LadderFlow,
  closeGate,
  decideAtRung,
  executeAfterRefill,
  executeAtRung,
  expectExecutedOnTheSubsidy,
  expectLadderRelayerTransaction,
} from './test_utils/gas_ladder.js';
import { PINNED_BASE_FEE_TX_FEES, setEthUsdPrice, setNextL1BaseFee } from './test_utils/l1/gas.js';
import { waitForL1 } from './test_utils/l1/l1.js';
import { FEED_ANSWER } from './test_utils/l1/price_feed_stub.js';
import {
  expectRelayerTransactionPaysItsGas,
  findRelayerTransactionHashes,
  readRelayerTransaction,
} from './test_utils/l1/relayer_transaction.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import {
  type WithdrawalRelayer,
  depositAndStoreFor,
  depositToAlice,
  expectStablecoinWithdrawalSubsidyMetersGas,
  startWithdrawalRelayer,
  withdrawWithBroadcast,
} from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const GWEI = 10n ** 9n;
const TOKEN = 10n ** 18n;
const DEPOSIT_AMOUNT = 1_000n * TOKEN;
const PROVER_TIP = 70n * TOKEN;
/** The processor tip. The subsidy comes on top of it. */
const PROCESSOR_TIP = 100n * TOKEN;
/**
 * The fee that the plain withdrawal executor takes from each withdrawal and pays to {@link FEE_BENEFICIARY}, as a
 * production deployment does. So a withdrawal makes the same token transfers as on mainnet.
 */
const WITHDRAWAL_FEE = TOKEN / 10n;
/** Receives the withdrawal fee. It already holds the token, as a production fee beneficiary does. */
const FEE_BENEFICIARY = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);

/** The subsidy cases' condition, the 5 gwei rung. There the wallet's tip is far below the relayer's floor. */
const SUBSIDY_CASE_RUNG: GasRung = { name: '5 gwei', baseFeeWei: parseGwei('5'), step: 'hold' };
/** The withdrawal subsidy's start price in production. */
const LADDER_START_PRICE_WEI = parseGwei('0.13');
/** The gas of a withdrawal that a code-free EOA relays through the OperationExecutor and the withdrawal subsidy. */
const RELAYED_WITHDRAWAL_GAS = 246_000n;
/**
 * The user's withdrawal tip. It pays the gas of a relayed withdrawal below the subsidy's start price, at the ladder's
 * ETH/USD price, and 20% more.
 */
const WALLET_TIP = (RELAYED_WITHDRAWAL_GAS * LADDER_START_PRICE_WEI * LADDER_ETH_USD * 12n) / 10n;
/** The ladder's subsidy pot and cap: about 100 times what the whole ladder can draw, so neither binds at a rung. */
const LADDER_POT = 10_000n * TOKEN;
/** The withdrawals of the busy-block case, each from its own account, all in one L2 block. */
const BUSY_BLOCK_WITHDRAWALS = 4;
/** The Outbox path of the only message of an epoch: the epoch tree of 32 checkpoints. */
const SHORTEST_OUTBOX_PATH = 5;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/**
 * What the withdrawal subsidy pays the relayer: the subsidy comes on top of the processor tip, and it pays for no more
 * gas than the relayer transaction used.
 */
describe('e2e_withdrawal_subsidy', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ accounts: { amount: BUSY_BLOCK_WITHDRAWALS } });
  }, TIMEOUT);

  afterAll(() => rollupSetup?.teardown());

  describe('with a withdrawal subsidy', () => {
    let portal: Portal;
    let broadcaster: BroadcasterContract;
    let relayer: WithdrawalRelayer;

    beforeAll(async () => {
      const { accounts, wallet } = rollupSetup.context;
      // The subsidy prices gas from a zero start price, and its 100-token cap never binds, so the relayer earns a
      // subsidy on top of its tip.
      portal = await new PortalFactory(rollupSetup).deployPortal({
        subsidyPricing: { withdrawalSubsidyStartPriceWei: 0n, maxSubsidyPerWithdrawal: 100n * TOKEN },
        subsidyBudget: 1_000n * TOKEN,
        mintAmount: DEPOSIT_AMOUNT,
        plainWithdrawalExecutorFee: { fee: WITHDRAWAL_FEE, beneficiary: FEE_BENEFICIARY },
      });
      ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
      relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
    }, TIMEOUT);

    // Stop the relayer before the ladder starts one on the same key.
    afterAll(() => relayer?.stop());

    it(
      'pays the relayer its processor tip and a subsidy for no more gas than it used',
      async () => {
        const { l1Client } = rollupSetup.context.deployL1ContractsValues;
        const balances = async () => ({
          recipient: await portal.getPublicTokenBalance(BOB_L1_RECIPIENT),
          relayer: await portal.getPublicTokenBalance(relayer.relayer),
          portal: await portal.getPortalBalance(),
        });

        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
        const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
          l1Recipient: BOB_L1_RECIPIENT,
          amount: DEPOSIT_AMOUNT,
          processorTip: PROCESSOR_TIP,
          proverTip: PROVER_TIP,
          executor: 'stablecoin',
        });
        // The relayer stores the operation from the unproven L2 head, and it waits until the Outbox carries the
        // withdrawal message.
        await relayer.waitForOperation(operationId, row => row.status === 'waiting');
        const before = await balances();
        const startBlock = await l1Client.getBlockNumber();

        await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
        await rollupSetup.waitForReceiptProven(receipt);
        await relayer.waitForOperation(operationId, row => row.status === 'executed');

        const hashes = await findRelayerTransactionHashes(l1Client, {
          token: portal.token.address,
          executor: relayer.executor,
          relayer: relayer.relayer,
          fromBlock: startBlock + 1n,
        });
        expect(hashes).toHaveLength(1);
        const relayerTx = await readRelayerTransaction(l1Client, hashes[0], {
          token: portal.token.address,
          executor: relayer.executor,
          relayer: relayer.relayer,
          subsidy: portal.stablecoinWithdrawalExecutor.subsidy,
        });
        logger.info(
          `Finalized at base fee ${relayerTx.baseFeePerGas} wei, gas used ${relayerTx.receipt.gasUsed}; payout ` +
            `${relayerTx.payout}, of which the subsidy paid ${relayerTx.subsidyPaid}`,
        );

        expectRelayerTransactionPaysItsGas(relayerTx, relayer.relayer, FEED_ANSWER);
        // The executor forwards the processor tip and the subsidy to the relayer.
        expect(relayerTx.subsidyPaid).toBeGreaterThan(0n);
        expect(relayerTx.payout).toBe(PROCESSOR_TIP + relayerTx.subsidyPaid);
        await expectStablecoinWithdrawalSubsidyMetersGas(l1Client, portal, relayerTx, FEED_ANSWER);

        const after = await balances();
        expect(after.relayer - before.relayer).toBe(PROCESSOR_TIP + relayerTx.subsidyPaid);
        expect(after.recipient - before.recipient).toBe(DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP - WITHDRAWAL_FEE);
        // The prover tip stays in the portal for the prover claim. The withdrawal fee goes to the fee beneficiary.
        expect(before.portal - after.portal).toBe(DEPOSIT_AMOUNT - PROVER_TIP);
      },
      TIMEOUT,
    );
  });

  /**
   * With a sufficient withdrawal subsidy, a profitable relayer finalizes a user's withdrawal at every rung of the gas
   * ladder. The pot is funded and the cap never binds, so the rungs check how the subsidy prices gas, not how much it
   * may pay. The tip is the wallet's: it covers the gas below the subsidy's start price.
   */
  describe('with a sufficient withdrawal subsidy, as L1 gas changes', () => {
    let portal: Portal;
    let broadcaster: BroadcasterContract;
    let relayer: WithdrawalRelayer;

    beforeAll(async () => {
      const { accounts, wallet, deployL1ContractsValues } = rollupSetup.context;
      portal = await new PortalFactory(rollupSetup).deployPortal({
        subsidyPricing: { withdrawalSubsidyStartPriceWei: LADDER_START_PRICE_WEI, maxSubsidyPerWithdrawal: LADDER_POT },
        subsidyBudget: LADDER_POT,
        mintAmount: BigInt(GAS_LADDER.length + 2 + BUSY_BLOCK_WITHDRAWALS) * DEPOSIT_AMOUNT,
        plainWithdrawalExecutorFee: { fee: WITHDRAWAL_FEE, beneficiary: FEE_BENEFICIARY },
      });
      ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
      // Each withdrawal of the ladder starts a new epoch, which prunes the unproven chain, so the setup is proven first.
      await rollupSetup.advanceAndProveEpoch();
      await closeGate(rollupSetup);
      relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      // A relayer and a fee beneficiary that already hold the token. Without them, the first relayer transaction of the
      // ladder also writes their new balances, so the result would depend on the order of the cases.
      for (const holder of [relayer.relayer, FEE_BENEFICIARY]) {
        await waitForL1(
          deployL1ContractsValues.l1Client,
          await portal.token.write.mint([holder.toString() as Address, 1n]),
        );
      }

      const subsidy = getContract({
        address: portal.stablecoinWithdrawalExecutor.subsidy.toString() as Address,
        abi: StablecoinWithdrawalSubsidyAbi,
        client: deployL1ContractsValues.l1Client,
      });
      expect(await subsidy.read.$pricing()).toEqual([LADDER_START_PRICE_WEI, LADDER_POT]);
      expect(await portal.getPublicTokenBalance(portal.stablecoinWithdrawalExecutor.subsidy)).toBe(LADDER_POT);

      // The Aztec L1 deploy pays tips of about 50 gwei. The relayer bids the lowest tip in the latest block, and the
      // sequencer bids the largest tip of the last blocks. Blocks with no tips bring both back to 1 gwei, as on a quiet
      // mainnet.
      await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
    }, TIMEOUT);

    afterAll(async () => {
      await relayer?.stop();
      await setEthUsdPrice(rollupSetup, FEED_ANSWER);
    });

    // The gate defers every operation between rungs. A failed rung's withdrawal stays pending, and a later rung can
    // finalize it too, so each rung finds its relayer transaction by its own recipient.
    afterEach(() => closeGate(rollupSetup));

    /**
     * Expects the relayer transaction `hash` to consume the only Outbox message of its epoch. Logs the shape of the
     * message's witness, the checkpoints of its epoch and the length of its path, and the gas of the transaction.
     */
    const expectOnlyMessageOfItsEpoch = async (hash: Hex) => {
      const { l1Client, l1ContractAddresses } = rollupSetup.context.deployL1ContractsValues;
      const outbox = l1ContractAddresses.outboxAddress.toString() as Address;
      const receipt = await l1Client.getTransactionReceipt({ hash });
      const consumed = parseEventLogs({ abi: OutboxAbi, eventName: 'MessageConsumed', logs: receipt.logs });
      expect(consumed).toHaveLength(1);
      const { epoch, leafId, numCheckpointsInEpoch } = consumed[0].args;
      const consumedInEpoch = await l1Client.getContractEvents({
        address: outbox,
        abi: OutboxAbi,
        eventName: 'MessageConsumed',
        args: { epoch },
        fromBlock: 0n,
      });
      expect(consumedInEpoch).toHaveLength(1);
      logger.info(
        `Relayer transaction ${hash} consumed the only message of epoch ${epoch}: ${numCheckpointsInEpoch} ` +
          `checkpoints, path length ${leafId.toString(2).length - 1}, gas used ${receipt.gasUsed}`,
      );
    };

    /**
     * A withdrawal from `portal` that tips the relayer `tip`. Each one pays a new recipient, which finds its relayer
     * transaction, and is the only message that its Outbox epoch consumes.
     */
    const withdrawalFlow = (name: string, tip: bigint): LadderFlow => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      return {
        name,
        token: portal.token.address,
        share: tip,
        subsidy: portal.stablecoinWithdrawalExecutor.subsidy,
        potBalance: () => portal.getPublicTokenBalance(portal.stablecoinWithdrawalExecutor.subsidy),
        prepare: async () => {
          // The Outbox keeps one bitmap of consumed messages for each epoch. A withdrawal that is not the first of its
          // epoch writes a used word of that bitmap, which costs about 17k gas less. The previous withdrawal is proven,
          // so a new epoch can start.
          await rollupSetup.context.cheatCodes.rollup.advanceToNextEpoch();
          const recipient = EthAddress.random();
          await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
          const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
            l1Recipient: recipient,
            amount: DEPOSIT_AMOUNT,
            processorTip: tip,
            proverTip: PROVER_TIP,
            executor: 'stablecoin',
          });
          await relayer.waitForOperation(operationId, row => row.status === 'waiting');
          // The gate defers the withdrawal once it is proven.
          await rollupSetup.waitForReceiptProven(receipt);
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
              expect(paid.args.value).toBe(DEPOSIT_AMOUNT - tip - PROVER_TIP - WITHDRAWAL_FEE);
              await expectOnlyMessageOfItsEpoch(paid.transactionHash);
              return paid.transactionHash;
            },
          };
        },
        expectSubsidyBound: (relayerTx, ethUsdAnswer) =>
          expectStablecoinWithdrawalSubsidyMetersGas(l1Client, portal, relayerTx, ethUsdAnswer),
      };
    };

    // The wallet's tip is below the relayer's floor, and the subsidy lifts the payout over it. The relayer finalizes
    // the withdrawal only if it counts the subsidy in the payout it quotes.
    it(
      `${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`,
      async () => {
        const flow = withdrawalFlow('withdrawal with a tip below the floor', WALLET_TIP);
        const relayerTx = await executeAtRung(rollupSetup, relayer, flow, SUBSIDY_CASE_RUNG);
        expectExecutedOnTheSubsidy(relayerTx, WALLET_TIP);
      },
      TIMEOUT,
    );

    it.each(GAS_LADDER)(
      '$name: a profitable relayer finalizes the withdrawal',
      async rung => {
        await executeAtRung(rollupSetup, relayer, withdrawalFlow('withdrawal', WALLET_TIP), rung);
      },
      TIMEOUT,
    );

    // Messages that share an L2 block share its out-hash subtree, so each one has a longer Outbox path than the only
    // message of an epoch, and its relayer transaction checks more of the path.
    it(
      `${SUBSIDY_CASE_RUNG.name}: a profitable relayer finalizes each withdrawal of a busy L2 block`,
      async () => {
        const { accounts, aztecNode, aztecNodeService, cheatCodes, deployL1ContractsValues } = rollupSetup.context;
        const { l1Client } = deployL1ContractsValues;
        const flow = withdrawalFlow('withdrawal in a busy block', WALLET_TIP);
        await cheatCodes.rollup.advanceToNextEpoch();
        const senders = accounts.slice(0, BUSY_BLOCK_WITHDRAWALS);
        for (const sender of senders) {
          await depositAndStoreFor(rollupSetup, portal, sender, DEPOSIT_AMOUNT);
        }

        // The sequencer holds the withdrawals until all of them are pending, then builds them into one block.
        const recipients = senders.map(() => EthAddress.random());
        const sequencer = aztecNodeService.getAutomineSequencer()!;
        sequencer.pause();
        let withdrawals: Awaited<ReturnType<typeof withdrawWithBroadcast>>[];
        try {
          const sent = Promise.all(
            senders.map((from, i) =>
              withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
                from,
                l1Recipient: recipients[i],
                amount: DEPOSIT_AMOUNT,
                processorTip: WALLET_TIP,
                proverTip: PROVER_TIP,
                executor: 'stablecoin',
              }),
            ),
          );
          await retryUntil(
            async () => (await aztecNode.getPendingTxCount()) >= BUSY_BLOCK_WITHDRAWALS || undefined,
            'the busy block withdrawals to be pending',
            300,
            1,
          );
          sequencer.resume();
          withdrawals = await sent;
        } finally {
          sequencer.resume();
        }
        expect(new Set(withdrawals.map(({ receipt }) => receipt.blockNumber)).size).toBe(1);
        for (const { operationId } of withdrawals) {
          await relayer.waitForOperation(operationId, row => row.status === 'waiting');
        }
        await rollupSetup.waitForReceiptProven(withdrawals[0].receipt);

        for (const { operationId } of withdrawals) {
          const { decision } = await decideAtRung(rollupSetup, relayer, operationId, SUBSIDY_CASE_RUNG);
          expect(decision).toBe('executed');
        }
        for (const recipient of recipients) {
          const [paid] = await l1Client.getContractEvents({
            address: portal.token.address,
            abi: TestERC20Abi,
            eventName: 'Transfer',
            args: { to: recipient.toString() as Address },
            fromBlock: 0n,
          });
          const [consumed] = parseEventLogs({
            abi: OutboxAbi,
            eventName: 'MessageConsumed',
            logs: (await l1Client.getTransactionReceipt({ hash: paid.transactionHash })).logs,
          });
          expect(consumed.args.leafId.toString(2).length - 1).toBeGreaterThan(SHORTEST_OUTBOX_PATH);
          const relayerTx = await readRelayerTransaction(l1Client, paid.transactionHash, {
            token: portal.token.address,
            executor: relayer.executor,
            relayer: relayer.relayer,
            subsidy: portal.stablecoinWithdrawalExecutor.subsidy,
          });
          await expectLadderRelayerTransaction(relayer, flow, relayerTx, { step: 'hold', subsidy: 'pays' });
        }
      },
      TIMEOUT,
    );

    // It empties the pot, so it runs after the rungs.
    it(
      `${SUBSIDY_CASE_RUNG.name}: the relayer defers on an empty pot and finalizes once the pot is funded`,
      async () => {
        const { l1Client } = rollupSetup.context.deployL1ContractsValues;
        const flow = withdrawalFlow('withdrawal after the pot is funded', WALLET_TIP);
        const relayerTx = await executeAfterRefill(rollupSetup, relayer, flow, SUBSIDY_CASE_RUNG, {
          emptyPot: async () => {
            await waitForL1(
              l1Client,
              await l1Client.writeContract({
                address: portal.stablecoinWithdrawalExecutor.subsidy.toString() as Address,
                abi: StablecoinWithdrawalSubsidyAbi,
                functionName: 'defund',
              }),
            );
          },
          refillPot: async () => {
            await waitForL1(
              l1Client,
              await portal.token.write.mint(
                [portal.stablecoinWithdrawalExecutor.subsidy.toString(), LADDER_POT],
                PINNED_BASE_FEE_TX_FEES,
              ),
            );
          },
        });
        expectExecutedOnTheSubsidy(relayerTx, WALLET_TIP);
      },
      TIMEOUT,
    );
  });
});
