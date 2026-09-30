import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';

import { TestERC20Abi, WithdrawalSubsidyAbi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, getContract } from 'viem';

import { setEthUsdPrice, setNextL1BaseFee } from './test_utils/l1/gas.js';
import { FEED_ANSWER, FEED_DECIMALS } from './test_utils/l1/price_feed_stub.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory, type SubsidyPricing } from './test_utils/portal/portal_factory.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import {
  type WithdrawalRelayer,
  depositToAlice,
  expectDeferred,
  startWithdrawalRelayer,
  withdrawWithBroadcast,
} from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const GWEI = 10n ** 9n;
const TOKEN = 10n ** 18n;
const DEPOSIT_AMOUNT = 1_000n * TOKEN;
const PROVER_TIP = 70n * TOKEN;
/**
 * The tip of the gas rows. At 1 gwei and 2000 USD/ETH the relayer's floor is a few tokens at most, so this tip clears
 * it. The squeeze rows raise the floor above it.
 */
const GAS_ROW_TIP = 10n * TOKEN;
/** The tip of the subsidized row: the subsidy comes on top of it. */
const PROCESSOR_TIP = 100n * TOKEN;
/** A tenth of a cent: far below what the relayer's gas costs at any row's condition. */
const PROCESSOR_TIP_BELOW_FLOOR = 10n ** 15n;
/** The relayer's fee ceiling is the gas price it quotes times 1.125 (`FEE_CEILING_BUMP` of its submitter). */
const FEE_CEILING_BUMP_PER_MILLE = 1_125n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/** One L1 condition the relayer quotes a withdrawal under, and what it does. */
interface Scenario {
  name: string;
  /** The base fee of the block the relayer quotes from. Each later block below its gas target lowers it. */
  baseFeeGwei: bigint;
  /** The ETH/USD answer of the feed, in whole dollars. */
  ethUsd: bigint;
  processorTip: bigint;
  expect: 'executed' | 'deferred' | 'deferred-then-executed';
  /** The condition that lets a deferred withdrawal settle. */
  recover?: { baseFeeGwei?: bigint; ethUsd?: bigint };
}

interface PortalKind {
  name: string;
  deployOptions: { subsidyPricing?: SubsidyPricing; subsidyBudget?: bigint };
  subsidized: boolean;
  /** The rows run in order. Every row except the last leaves nothing pending. */
  scenarios: Scenario[];
}

const PORTAL_KINDS: PortalKind[] = [
  {
    name: 'without a subsidy',
    deployOptions: {},
    subsidized: false,
    scenarios: [
      { name: 'quiet gas', baseFeeGwei: 1n, ethUsd: 2_000n, processorTip: GAS_ROW_TIP, expect: 'executed' },
      // At 300 gwei the floor is at least 127k gas x 1.125 x 300 gwei x 2000 USD/ETH, about 86 tokens, before drift.
      {
        name: 'gas spike',
        baseFeeGwei: 300n,
        ethUsd: 2_000n,
        processorTip: GAS_ROW_TIP,
        expect: 'deferred-then-executed',
        recover: { baseFeeGwei: 1n },
      },
      // At 500,000 USD/ETH the floor is 250 times the quiet one: at least 127k gas x 1.125 x 1 gwei x 500,000 USD/ETH,
      // about 71 tokens, before drift.
      {
        name: 'ETH price rise',
        baseFeeGwei: 1n,
        ethUsd: 500_000n,
        processorTip: GAS_ROW_TIP,
        expect: 'deferred-then-executed',
        recover: { ethUsd: 2_000n },
      },
      // It stays pending, so it runs last.
      {
        name: 'tip below the floor',
        baseFeeGwei: 1n,
        ethUsd: 2_000n,
        processorTip: PROCESSOR_TIP_BELOW_FLOOR,
        expect: 'deferred',
      },
    ],
  },
  {
    name: 'with a withdrawal subsidy',
    // The subsidy prices gas from a zero start price, and its 100-token cap never binds, so the relayer earns a
    // subsidy on top of its tip.
    deployOptions: {
      subsidyPricing: { withdrawalSubsidyStartPriceWei: 0n, maxSubsidyPerWithdrawal: 100n * TOKEN },
      subsidyBudget: 1_000n * TOKEN,
    },
    subsidized: true,
    scenarios: [
      { name: 'quiet gas', baseFeeGwei: 1n, ethUsd: 2_000n, processorTip: PROCESSOR_TIP, expect: 'executed' },
    ],
  },
];

const feedAnswer = (ethUsd: bigint) => ethUsd * 10n ** BigInt(FEED_DECIMALS);
/** The relayer's `minPayout`: the gas at the fee ceiling, in USD-pegged token units (`ChainlinkPriceOracle.weiToUSD`). */
const floorOf = (gas: bigint, maxFeePerGas: bigint, ethUsd: bigint) => {
  const denominator = 10n ** BigInt(FEED_DECIMALS);
  return (gas * maxFeePerGas * feedAnswer(ethUsd) + denominator - 1n) / denominator;
};

/**
 * What the production relayer does with a withdrawal under different L1 conditions: it settles only when the payout
 * covers its gas at the fee ceiling it quotes, defers a short withdrawal without charging an attempt, and settles it
 * once the base fee or the ETH price comes back down. A subsidized portal pays for no more gas than the settlement
 * used.
 *
 * Each row sets its condition while the withdrawal is still unproven: the relayer cannot quote it before the proof,
 * so the first quote sees the row's condition.
 */
describe('e2e_withdrawal_relayer_economics', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
  }, TIMEOUT);

  afterAll(() => rollupSetup?.teardown());

  describe.each(PORTAL_KINDS)('$name', ({ deployOptions, subsidized, scenarios }) => {
    let portal: Portal;
    let broadcaster: BroadcasterContract;
    let relayer: WithdrawalRelayer;

    beforeAll(async () => {
      const { accounts, wallet } = rollupSetup.context;
      portal = await new PortalFactory(rollupSetup).deployPortal({
        ...deployOptions,
        mintAmount: BigInt(scenarios.length) * DEPOSIT_AMOUNT,
      });
      ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
      relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
    }, TIMEOUT);

    // Stop the relayer before the next portal kind starts one on the same key.
    afterAll(() => relayer?.stop());

    // A failed row must not change the condition of the rows after it.
    afterEach(async () => {
      await setEthUsdPrice(rollupSetup, FEED_ANSWER);
      await setNextL1BaseFee(rollupSetup, GWEI);
    });

    const balances = async () => ({
      recipient: await portal.getPublicTokenBalance(BOB_L1_RECIPIENT),
      relayer: await portal.getPublicTokenBalance(relayer.relayer),
      portal: await portal.getPortalBalance(),
    });

    /** Sets the ETH price and the base fee, in that order, so the latest block carries the base fee. */
    const applyCondition = async ({ baseFeeGwei, ethUsd }: { baseFeeGwei?: bigint; ethUsd?: bigint }) => {
      if (ethUsd !== undefined) {
        await setEthUsdPrice(rollupSetup, feedAnswer(ethUsd));
      }
      if (baseFeeGwei !== undefined) {
        await setNextL1BaseFee(rollupSetup, baseFeeGwei * GWEI, { mine: true });
      }
    };

    it.each(scenarios)(
      '$name: $expect',
      async scenario => {
        const { l1Client } = rollupSetup.context.deployL1ContractsValues;
        const { executor } = relayer;

        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
        const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
          l1Recipient: BOB_L1_RECIPIENT,
          amount: DEPOSIT_AMOUNT,
          processorTip: scenario.processorTip,
          proverTip: PROVER_TIP,
        });
        // The relayer stores the operation from the unproven L2 head, and it waits until the Outbox carries the burn.
        await relayer.waitForOperation(operationId, row => row.status === 'waiting');
        const before = await balances();
        const rowStartBlock = await l1Client.getBlockNumber();

        await applyCondition(scenario);
        await rollupSetup.waitForReceiptProven(receipt);

        if (scenario.expect !== 'executed') {
          // The relayer quotes from the latest block. The settlement uses at least the gas the subsidy models, so
          // this is a lower bound of the relayer's floor.
          const subsidy = getContract({
            address: portal.withdrawalSubsidyAddress.toString() as Address,
            abi: WithdrawalSubsidyAbi,
            client: l1Client,
          });
          const modeledGas = await subsidy.read.WITHDRAWAL_TX_GAS();
          const { baseFeePerGas } = await l1Client.getBlock({ blockTag: 'latest' });
          const floorAtLeast = floorOf(
            modeledGas,
            (baseFeePerGas! * FEE_CEILING_BUMP_PER_MILLE) / 1_000n,
            scenario.ethUsd,
          );
          logger.info(`${scenario.name}: base fee ${baseFeePerGas} wei, floor at least ${floorAtLeast}`);
          expect(floorAtLeast).toBeGreaterThan(scenario.processorTip);

          await expectDeferred(relayer, operationId);
          expect(await balances()).toEqual(before);
          if (scenario.expect === 'deferred') {
            return;
          }
          await applyCondition(scenario.recover!);
        }

        await relayer.waitForOperation(operationId, row => row.status === 'executed');

        // The executor forwards the whole payout to the relayer in the settlement tx.
        const payouts = await l1Client.getContractEvents({
          address: portal.token.address,
          abi: TestERC20Abi,
          eventName: 'Transfer',
          args: { from: executor.toString() as Address, to: relayer.relayer.toString() as Address },
          fromBlock: rowStartBlock + 1n,
        });
        expect(payouts).toHaveLength(1);
        const settlementHash = payouts[0].transactionHash;
        const settlement = await l1Client.getTransactionReceipt({ hash: settlementHash });
        const settlementTx = await l1Client.getTransaction({ hash: settlementHash });
        expect(settlement.from.toLowerCase()).toBe(relayer.relayer.toString().toLowerCase());

        // The settlement tx carries the fee ceiling and the gas limit the relayer priced its floor with.
        const quoteBlock = await l1Client.getBlock({ blockNumber: settlement.blockNumber - 1n });
        expect(settlementTx.maxFeePerGas!).toBeGreaterThanOrEqual(
          (quoteBlock.baseFeePerGas! * FEE_CEILING_BUMP_PER_MILLE) / 1_000n,
        );
        const settledEthUsd = scenario.recover?.ethUsd ?? scenario.ethUsd;
        const floor = floorOf(settlementTx.gas, settlementTx.maxFeePerGas!, settledEthUsd);

        const after = await balances();
        const received = after.relayer - before.relayer;
        logger.info(
          `${scenario.name}: quoted at base fee ${quoteBlock.baseFeePerGas} wei, ceiling ${settlementTx.maxFeePerGas} ` +
            `wei, gas limit ${settlementTx.gas}, floor ${floor}; the relayer received ${received}`,
        );
        // The relayer settles only when the payout covers its gas at the fee ceiling.
        expect(received).toBeGreaterThanOrEqual(floor);
        if (subsidized) {
          const subsidy = getContract({
            address: portal.withdrawalSubsidyAddress.toString() as Address,
            abi: WithdrawalSubsidyAbi,
            client: l1Client,
          });
          const modeledGas = await subsidy.read.WITHDRAWAL_TX_GAS();
          // The forge tests of WithdrawalSubsidy pin the payout formula. The e2e pins its bounds: the subsidy pays for
          // no more than the modeled gas at the settlement's gas price, and the model is no more than the gas used.
          const subsidyPaid = received - scenario.processorTip;
          expect(subsidyPaid).toBeGreaterThan(0n);
          expect(subsidyPaid).toBeLessThanOrEqual(
            (modeledGas * settlement.effectiveGasPrice * feedAnswer(settledEthUsd)) / 10n ** BigInt(FEED_DECIMALS),
          );
          expect(modeledGas).toBeLessThanOrEqual(settlement.gasUsed);
        } else {
          expect(received).toBe(scenario.processorTip);
        }
        expect(after.recipient - before.recipient).toBe(DEPOSIT_AMOUNT - scenario.processorTip - PROVER_TIP);
        // The prover tip stays in the portal for the prover claim.
        expect(before.portal - after.portal).toBe(DEPOSIT_AMOUNT - PROVER_TIP);
      },
      TIMEOUT,
    );
  });
});
