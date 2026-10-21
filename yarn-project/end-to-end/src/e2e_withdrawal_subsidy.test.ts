import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { PlainWithdrawalSubsidyAbi, TestERC20Abi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, getContract, parseGwei } from 'viem';

import {
  GAS_LADDER,
  type GasRung,
  type LadderFlow,
  closeGate,
  executeAfterRefill,
  executeAtRung,
  expectExecutedOnTheSubsidy,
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
  depositToAlice,
  expectWithdrawalSubsidyWithinGas,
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

/** The wallet's withdrawal tip. It covers the gas below the subsidy's start price: about 250k gas x 0.13 gwei. */
const WALLET_TIP = TOKEN / 10n;
/** The subsidy case's condition. At 50 gwei the subsidy is a large share of the relayer's floor. */
const SUBSIDY_CASE_RUNG: GasRung = { name: '50 gwei', baseFeeWei: parseGwei('50'), step: 'hold' };
/**
 * Below the relayer's floor at {@link SUBSIDY_CASE_RUNG}, about 32 tokens, and above it with the subsidy, about 17
 * tokens, on top. The subsidy's transfer adds gas, so the floor with it is about 38 tokens.
 */
const SUBSIDY_DECIDES_TIP = 26n * TOKEN;
/** The withdrawal subsidy's start price in production. */
const LADDER_START_PRICE_WEI = parseGwei('0.13');
/** The ladder's subsidy pot and cap: about 100 times what the whole ladder can draw, so neither binds at a rung. */
const LADDER_POT = 10_000n * TOKEN;
/** `IExecutor.Flow.Withdrawal`. */
const WITHDRAWAL_FLOW = 0;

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
    rollupSetup = await RollupSetup.create();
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
          subsidy: portal.withdrawalSubsidyAddress,
        });
        logger.info(
          `Finalized at base fee ${relayerTx.baseFeePerGas} wei, gas used ${relayerTx.receipt.gasUsed}; payout ` +
            `${relayerTx.payout}, of which the subsidy paid ${relayerTx.subsidyPaid}`,
        );

        expectRelayerTransactionPaysItsGas(relayerTx, relayer.relayer, FEED_ANSWER);
        // The executor forwards the processor tip and the subsidy to the relayer.
        expect(relayerTx.subsidyPaid).toBeGreaterThan(0n);
        expect(relayerTx.payout).toBe(PROCESSOR_TIP + relayerTx.subsidyPaid);
        await expectWithdrawalSubsidyWithinGas(l1Client, portal, relayerTx, FEED_ANSWER);

        const after = await balances();
        expect(after.relayer - before.relayer).toBe(PROCESSOR_TIP + relayerTx.subsidyPaid);
        expect(after.recipient - before.recipient).toBe(DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP);
        // The prover tip stays in the portal for the prover claim.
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
        mintAmount: BigInt(GAS_LADDER.length + 2) * DEPOSIT_AMOUNT,
      });
      ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
      await closeGate(rollupSetup);
      relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);

      const subsidy = getContract({
        address: portal.withdrawalSubsidyAddress.toString() as Address,
        abi: PlainWithdrawalSubsidyAbi,
        client: deployL1ContractsValues.l1Client,
      });
      expect(await subsidy.read.$flowPricing([WITHDRAWAL_FLOW])).toEqual([LADDER_START_PRICE_WEI, LADDER_POT]);
      expect(await portal.getPublicTokenBalance(portal.withdrawalSubsidyAddress)).toBe(LADDER_POT);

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
     * A withdrawal from `portal` that tips the relayer `tip`. Each one pays a new recipient, which finds its relayer
     * transaction.
     */
    const withdrawalFlow = (name: string, tip: bigint): LadderFlow => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      return {
        name,
        token: portal.token.address,
        share: tip,
        subsidy: portal.withdrawalSubsidyAddress,
        potBalance: () => portal.getPublicTokenBalance(portal.withdrawalSubsidyAddress),
        prepare: async () => {
          const recipient = EthAddress.random();
          await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
          const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
            l1Recipient: recipient,
            amount: DEPOSIT_AMOUNT,
            processorTip: tip,
            proverTip: PROVER_TIP,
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
              expect(paid.args.value).toBe(DEPOSIT_AMOUNT - tip - PROVER_TIP);
              return paid.transactionHash;
            },
          };
        },
        expectSubsidyBound: (relayerTx, ethUsdAnswer) =>
          expectWithdrawalSubsidyWithinGas(l1Client, portal, relayerTx, ethUsdAnswer),
      };
    };

    // A tip below the relayer's floor that the subsidy lifts over it. The relayer finalizes the withdrawal only if it
    // counts the subsidy in the payout it quotes.
    it(
      `${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`,
      async () => {
        const flow = withdrawalFlow('withdrawal with a tip below the floor', SUBSIDY_DECIDES_TIP);
        const relayerTx = await executeAtRung(rollupSetup, relayer, flow, SUBSIDY_CASE_RUNG);
        expectExecutedOnTheSubsidy(relayerTx, SUBSIDY_DECIDES_TIP);
      },
      TIMEOUT,
    );

    // The withdrawal subsidy is priced below the gas of a relayer transaction, so a rung where it pays is red until its
    // pricing is fixed. `it.failing` passes while that rung fails.
    for (const rung of GAS_LADDER) {
      (rung.belowSubsidyRange ? it : it.failing)(
        `${rung.name}: a profitable relayer finalizes the withdrawal`,
        async () => {
          await executeAtRung(rollupSetup, relayer, withdrawalFlow('withdrawal', WALLET_TIP), rung);
        },
        TIMEOUT,
      );
    }

    // It empties the pot, so it runs after the rungs.
    it(
      `${SUBSIDY_CASE_RUNG.name}: the relayer defers on an empty pot and finalizes once the pot is funded`,
      async () => {
        const { l1Client } = rollupSetup.context.deployL1ContractsValues;
        const flow = withdrawalFlow('withdrawal after the pot is funded', SUBSIDY_DECIDES_TIP);
        const relayerTx = await executeAfterRefill(rollupSetup, relayer, flow, SUBSIDY_CASE_RUNG, {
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
        });
        expectExecutedOnTheSubsidy(relayerTx, SUBSIDY_DECIDES_TIP);
      },
      TIMEOUT,
    );
  });
});
