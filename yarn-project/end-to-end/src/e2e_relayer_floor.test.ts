import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { setEthUsdPrice, setNextL1BaseFee } from './test_utils/l1/gas.js';
import { FEED_ANSWER, feedAnswer } from './test_utils/l1/price_feed_stub.js';
import {
  INTRINSIC_TX_GAS,
  expectRelayerTransactionPaysItsGas,
  findRelayerTransactionHashes,
  gasCostInDAI,
  readRelayerTransaction,
} from './test_utils/l1/relayer_transaction.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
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
/** A tenth of a cent: below what any transaction's gas costs at the row's condition. */
const PROCESSOR_TIP_BELOW_FLOOR = 10n ** 15n;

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
  /** The condition that lets the relayer finalize a deferred withdrawal. */
  recover?: { baseFeeGwei?: bigint; ethUsd?: bigint };
}

/** The rows run in order. Every row except the last leaves nothing pending. */
const SCENARIOS: Scenario[] = [
  { name: 'quiet gas', baseFeeGwei: 1n, ethUsd: 2_000n, processorTip: GAS_ROW_TIP, expect: 'executed' },
  {
    name: 'gas spike',
    baseFeeGwei: 300n,
    ethUsd: 2_000n,
    processorTip: GAS_ROW_TIP,
    expect: 'deferred-then-executed',
    recover: { baseFeeGwei: 1n },
  },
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
];

/**
 * The relayer's profit floor. It is the same code for every L1 operation: the relayer executes an operation only when
 * the payout covers its gas at the gas price it quotes, and the executor enforces that gas cost at the gas price that
 * the relayer transaction pays. It defers a short operation without charging an attempt, and
 * it executes the operation once the base fee or the ETH price comes back down. The rows run on withdrawals from a
 * portal with no subsidy, so the processor tip is the whole payout.
 *
 * Each row sets its condition while the withdrawal is still unproven: the relayer cannot quote it before the proof,
 * so the first quote sees the row's condition.
 */
describe('e2e_relayer_floor', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  let relayer: WithdrawalRelayer;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    const { accounts, wallet } = rollupSetup.context;
    portal = await new PortalFactory(rollupSetup).deployPortal({
      mintAmount: BigInt(SCENARIOS.length) * DEPOSIT_AMOUNT,
    });
    ({ contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] }));
    relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
  }, TIMEOUT);

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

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

  it.each(SCENARIOS)(
    '$name: $expect',
    async scenario => {
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;

      await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
      const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
        l1Recipient: BOB_L1_RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        processorTip: scenario.processorTip,
        proverTip: PROVER_TIP,
      });
      // The relayer stores the operation from the unproven L2 head, and it waits until the Outbox carries the
      // withdrawal message.
      await relayer.waitForOperation(operationId, row => row.status === 'waiting');
      const before = await balances();
      const rowStartBlock = await l1Client.getBlockNumber();

      await applyCondition(scenario);
      await rollupSetup.waitForReceiptProven(receipt);

      // The base fee after the relayer deferred. No block of this suite fills its gas target, so the base fee only falls,
      // and this one is at most the base fee that the relayer quoted at.
      let deferredAtBaseFee: bigint | undefined;
      if (scenario.expect !== 'executed') {
        await expectDeferred(relayer, operationId);
        expect(await balances()).toEqual(before);
        deferredAtBaseFee = (await l1Client.getBlock({ blockTag: 'latest' })).baseFeePerGas!;
        if (scenario.expect === 'deferred') {
          // Every transaction uses at least the intrinsic gas, so the condition alone puts the gas cost above the tip.
          expect(gasCostInDAI(INTRINSIC_TX_GAS, deferredAtBaseFee, feedAnswer(scenario.ethUsd))).toBeGreaterThan(
            scenario.processorTip,
          );
          return;
        }
        await applyCondition(scenario.recover!);
      }

      await relayer.waitForOperation(operationId, row => row.status === 'executed');

      const hashes = await findRelayerTransactionHashes(l1Client, {
        token: portal.token.address,
        executor: relayer.executor,
        relayer: relayer.relayer,
        fromBlock: rowStartBlock + 1n,
      });
      expect(hashes).toHaveLength(1);
      const relayerTx = await readRelayerTransaction(l1Client, hashes[0], {
        token: portal.token.address,
        executor: relayer.executor,
        relayer: relayer.relayer,
        subsidy: portal.withdrawalSubsidyAddress,
      });
      const executedEthUsd = scenario.recover?.ethUsd ?? scenario.ethUsd;
      logger.info(
        `${scenario.name}: finalized at base fee ${relayerTx.baseFeePerGas} wei, priority fee ` +
          `${relayerTx.tx.maxPriorityFeePerGas} wei, ceiling ${relayerTx.tx.maxFeePerGas} wei, gas used ` +
          `${relayerTx.receipt.gasUsed}; payout ${relayerTx.payout}, requiredPayout ${relayerTx.requiredPayout}`,
      );
      // The required payout covers the gas, and the payout covers the required payout.
      expectRelayerTransactionPaysItsGas(relayerTx, relayer.relayer, feedAnswer(executedEthUsd));
      expect(relayerTx.payout).toBe(scenario.processorTip);
      expect(relayerTx.subsidyPaid).toBe(0n);
      if (deferredAtBaseFee !== undefined) {
        // The relayer transaction executes the same operation, so its gas at the deferred base fee, without the tip, is
        // a lower bound of the gas cost that the relayer deferred at.
        expect(gasCostInDAI(relayerTx.receipt.gasUsed, deferredAtBaseFee, feedAnswer(scenario.ethUsd))).toBeGreaterThan(
          scenario.processorTip,
        );
      }

      const after = await balances();
      expect(after.relayer - before.relayer).toBe(scenario.processorTip);
      expect(after.recipient - before.recipient).toBe(DEPOSIT_AMOUNT - scenario.processorTip - PROVER_TIP);
      // The prover tip stays in the portal for the prover claim.
      expect(before.portal - after.portal).toBe(DEPOSIT_AMOUNT - PROVER_TIP);
    },
    TIMEOUT,
  );
});
