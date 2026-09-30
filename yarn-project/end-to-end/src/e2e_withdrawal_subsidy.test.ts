import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';

import { TestERC20Abi, WithdrawalSubsidyAbi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, getContract, parseGwei } from 'viem';

import {
  GAS_LADDER,
  type GasRung,
  LADDER_ETH_USD,
  type LadderSettlement,
  closeGate,
  decideAtRung,
  expectProfitableSettlement,
  expectSettledOnTheSubsidy,
} from './test_utils/gas_ladder.js';
import { setEthUsdPrice, setNextL1BaseFee } from './test_utils/l1/gas.js';
import { FEED_ANSWER } from './test_utils/l1/price_feed_stub.js';
import { expectSettlementPaysItsGas, findSettlementHashes, readSettlement } from './test_utils/l1/settlement.js';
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
/** More than any one rung's subsidy. Each rung checks the pot still holds it. */
const RUNG_SUBSIDY_BOUND = 100n * TOKEN;
/** `IExecutor.Flow.Withdrawal`. */
const WITHDRAWAL_FLOW = 0;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/**
 * What the withdrawal subsidy pays the relayer: the subsidy comes on top of the processor tip, and it pays for no more
 * gas than the settlement used.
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
        // The relayer stores the operation from the unproven L2 head, and it waits until the Outbox carries the burn.
        await relayer.waitForOperation(operationId, row => row.status === 'waiting');
        const before = await balances();
        const startBlock = await l1Client.getBlockNumber();

        await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
        await rollupSetup.waitForReceiptProven(receipt);
        await relayer.waitForOperation(operationId, row => row.status === 'executed');

        const hashes = await findSettlementHashes(l1Client, {
          token: portal.token.address,
          executor: relayer.executor,
          relayer: relayer.relayer,
          fromBlock: startBlock + 1n,
        });
        expect(hashes).toHaveLength(1);
        const settlement = await readSettlement(l1Client, hashes[0], {
          token: portal.token.address,
          executor: relayer.executor,
          relayer: relayer.relayer,
          subsidy: portal.withdrawalSubsidyAddress,
        });
        logger.info(
          `Settled at base fee ${settlement.baseFeePerGas} wei, gas used ${settlement.receipt.gasUsed}; payout ` +
            `${settlement.payout}, of which the subsidy paid ${settlement.subsidyPaid}`,
        );

        expectSettlementPaysItsGas(settlement, relayer.relayer, FEED_ANSWER);
        // The executor forwards the processor tip and the subsidy to the relayer.
        expect(settlement.subsidyPaid).toBeGreaterThan(0n);
        expect(settlement.payout).toBe(PROCESSOR_TIP + settlement.subsidyPaid);
        await expectWithdrawalSubsidyWithinGas(l1Client, portal, settlement, FEED_ANSWER);

        const after = await balances();
        expect(after.relayer - before.relayer).toBe(PROCESSOR_TIP + settlement.subsidyPaid);
        expect(after.recipient - before.recipient).toBe(DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP);
        // The prover tip stays in the portal for the prover claim.
        expect(before.portal - after.portal).toBe(DEPOSIT_AMOUNT - PROVER_TIP);
      },
      TIMEOUT,
    );
  });

  /**
   * With a sufficient withdrawal subsidy, a profitable relayer settles a user's withdrawal at every rung of the gas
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
        mintAmount: BigInt(GAS_LADDER.length + 1) * DEPOSIT_AMOUNT,
      });
      ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
      await closeGate(rollupSetup);
      relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);

      const subsidy = getContract({
        address: portal.withdrawalSubsidyAddress.toString() as Address,
        abi: WithdrawalSubsidyAbi,
        client: deployL1ContractsValues.l1Client,
      });
      expect(await subsidy.read.$flowPricing([WITHDRAWAL_FLOW])).toEqual([LADDER_START_PRICE_WEI, LADDER_POT]);
      expect(await portal.getPublicTokenBalance(portal.withdrawalSubsidyAddress)).toBe(LADDER_POT);

      // The Aztec L1 deploy pays tips of about 50 gwei, and every later sender bids at least the recent tip. Blocks
      // with no tips bring every bid back to anvil's 1 gwei suggestion, as on a quiet mainnet.
      await setNextL1BaseFee(rollupSetup, GWEI, { mine: true });
    }, TIMEOUT);

    afterAll(async () => {
      await relayer?.stop();
      await setEthUsdPrice(rollupSetup, FEED_ANSWER);
    });

    // The gate defers every operation between rungs. A failed rung's withdrawal stays pending, and a later rung can
    // settle it too, so each rung finds its settlement by its own recipient.
    afterEach(() => closeGate(rollupSetup));

    /** Withdraws with a tip of `tip`, runs `rung` for it, and expects a profitable settlement with a subsidy. */
    const settleAtRung = async (rung: GasRung, tip: bigint): Promise<LadderSettlement> => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      const { executor } = relayer;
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
      expect(await portal.getPublicTokenBalance(portal.withdrawalSubsidyAddress)).toBeGreaterThan(RUNG_SUBSIDY_BOUND);

      const { decision, baseFeeWei } = await decideAtRung(rollupSetup, relayer, operationId, rung);
      logger.info(`${rung.name}: the relayer decided ${decision} at a base fee of ${baseFeeWei} wei`);
      expect(decision).toBe('executed');

      // The settlement is the tx that paid this rung's recipient.
      const [paid] = await l1Client.getContractEvents({
        address: portal.token.address,
        abi: TestERC20Abi,
        eventName: 'Transfer',
        args: { to: recipient.toString() as Address },
        fromBlock: 0n,
      });
      expect(paid.args.value).toBe(DEPOSIT_AMOUNT - tip - PROVER_TIP);
      // The executor forwards the tip and the subsidy to the relayer in the settlement tx.
      const settlement = await expectProfitableSettlement(l1Client, {
        hash: paid.transactionHash,
        token: portal.token.address,
        executor: executor.toString() as Address,
        subsidy: portal.withdrawalSubsidyAddress.toString() as Address,
        relayer: relayer.relayer,
        rung,
      });
      // The subsidy pays for no more than the modeled gas at the settlement's gas price.
      const { effectiveGasPrice } = await l1Client.getTransactionReceipt({ hash: paid.transactionHash });
      const modeledGas = await getContract({
        address: portal.withdrawalSubsidyAddress.toString() as Address,
        abi: WithdrawalSubsidyAbi,
        client: l1Client,
      }).read.WITHDRAWAL_TX_GAS();
      expect(settlement.subsidyPaid).toBeLessThanOrEqual(modeledGas * effectiveGasPrice * LADDER_ETH_USD);
      return settlement;
    };

    // A tip below the relayer's floor that the subsidy lifts over it. It settles only if the relayer counts the
    // subsidy in the payout it quotes.
    it(
      `${SUBSIDY_CASE_RUNG.name}: the relayer counts the subsidy toward its floor`,
      async () => {
        const settlement = await settleAtRung(SUBSIDY_CASE_RUNG, SUBSIDY_DECIDES_TIP);
        expectSettledOnTheSubsidy(settlement, SUBSIDY_DECIDES_TIP);
      },
      TIMEOUT,
    );

    it.each(GAS_LADDER)(
      '$name: a profitable relayer settles the withdrawal',
      async rung => {
        await settleAtRung(rung, WALLET_TIP);
      },
      TIMEOUT,
    );
  });
});
