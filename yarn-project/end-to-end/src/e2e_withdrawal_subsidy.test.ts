import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';

import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';

import { setNextL1BaseFee } from './test_utils/l1/gas.js';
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

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/**
 * What the withdrawal subsidy pays the relayer: the subsidy comes on top of the processor tip, and it pays for no more
 * gas than the settlement used.
 */
describe('e2e_withdrawal_subsidy', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  let relayer: WithdrawalRelayer;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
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

  afterAll(async () => {
    await relayer?.stop();
    await rollupSetup?.teardown();
  });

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
