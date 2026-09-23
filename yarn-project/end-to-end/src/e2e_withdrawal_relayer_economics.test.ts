import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec/foundation/eth-address';
import { sleep } from '@aztec/foundation/sleep';

import { TestERC20Abi, WithdrawalSubsidyAbi } from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, getContract } from 'viem';

import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';
import {
  WITHDRAWAL_RELAYER_POLL_INTERVAL_MS,
  depositToAlice,
  gasCostInToken,
  startWithdrawalRelayer,
  waitForRow,
  withdrawWithBroadcast,
} from './test_utils/withdrawal_relayer.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n * 10n ** 18n;
// Clears the gas-priced `minPayout` at the stubbed 2000 USD/ETH feed.
const PROCESSOR_TIP = 100n * 10n ** 18n;
const PROVER_TIP = 70n * 10n ** 18n;
/** A tenth of a cent: far below what the relayer's gas costs at the stubbed feed. */
const PROCESSOR_TIP_BELOW_FLOOR = 10n ** 15n;

const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

/**
 * What the production relayer earns for a withdrawal: never a settlement whose payout is short of its gas, and a
 * subsidy for no more gas than the settlement used. Each case waits for one burn to prove, and a suite fits two.
 */
describe('e2e_withdrawal_relayer_economics', () => {
  let rollupSetup: RollupSetup;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ mode: 'prover' });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'holds a withdrawal whose processor tip does not cover the relayer gas',
    async () => {
      const { accounts, wallet } = rollupSetup.context;
      const portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
      const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      try {
        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
        const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
          l1Recipient: BOB_L1_RECIPIENT,
          amount: DEPOSIT_AMOUNT,
          processorTip: PROCESSOR_TIP_BELOW_FLOOR,
          proverTip: PROVER_TIP,
        });
        await rollupSetup.waitForReceiptProven(receipt);

        // The Outbox carries the message, so the operation is priced, and the payout falls short of the gas.
        await waitForRow(
          relayer,
          operationId,
          'the withdrawal deferred by the minimum payout',
          row => row.status === 'pending' && row.lastReason === 'unprofitable',
        );
        await sleep(2 * WITHDRAWAL_RELAYER_POLL_INTERVAL_MS);
        // A short payout never burns the retry budget, so the operation stays for a later, cheaper block.
        const held = (await relayer.store.getPendingL1Operation(operationId))!;
        expect(held).toMatchObject({ status: 'pending', attempts: 0 });
        expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
        expect(await portal.getPublicTokenBalance(relayer.relayer)).toBe(0n);
        expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'pays the relayer its processor tip and a subsidy for no more gas than it used',
    async () => {
      const { accounts, wallet } = rollupSetup.context;
      const { l1Client } = rollupSetup.context.deployL1ContractsValues;
      // The subsidy prices every wei of the base fee and at most 0.1 gwei of priority fee. Its 100-token cap never
      // binds, so the payout is the tip plus the modeled gas at that price.
      const portal = await new PortalFactory(rollupSetup).deployPortal({
        mintAmount: DEPOSIT_AMOUNT,
        subsidyPricing: { withdrawalSubsidyStartPriceWei: 0n, maxSubsidyPerWithdrawal: 100n * 10n ** 18n },
        subsidyBudget: 1_000n * 10n ** 18n,
      });
      const { contract: broadcaster } = await BroadcasterContract.deploy(wallet).send({ from: accounts[0] });
      const relayer = await startWithdrawalRelayer(rollupSetup, portal, broadcaster);
      try {
        await depositToAlice(rollupSetup, portal, DEPOSIT_AMOUNT);
        const { operationId, receipt } = await withdrawWithBroadcast(rollupSetup, portal, broadcaster, {
          l1Recipient: BOB_L1_RECIPIENT,
          amount: DEPOSIT_AMOUNT,
          processorTip: PROCESSOR_TIP,
          proverTip: PROVER_TIP,
        });
        await rollupSetup.waitForReceiptProven(receipt);
        await waitForRow(
          relayer,
          operationId,
          'the subsidised withdrawal settling through the OperationExecutor',
          row => row.status === 'executed',
        );

        // The executor forwards the whole payout to the relayer in the settlement tx.
        const [payout] = await l1Client.getContractEvents({
          address: portal.token.address,
          abi: TestERC20Abi,
          eventName: 'Transfer',
          args: { from: relayer.executor.toString() as Address, to: relayer.relayer.toString() as Address },
          fromBlock: 0n,
        });
        const settlement = await l1Client.getTransactionReceipt({ hash: payout.transactionHash });
        expect(settlement.from.toLowerCase()).toBe(relayer.relayer.toString().toLowerCase());
        const received = await portal.getPublicTokenBalance(relayer.relayer);
        const subsidy = getContract({
          address: portal.withdrawalSubsidyAddress.toString() as Address,
          abi: WithdrawalSubsidyAbi,
          client: l1Client,
        });
        const modeledGas = await subsidy.read.WITHDRAWAL_TX_GAS();
        const maxPriorityFee = await subsidy.read.MAX_PRIORITY_FEE_WEI();
        const { baseFeePerGas } = await l1Client.getBlock({ blockNumber: settlement.blockNumber });
        const cappedGasPrice =
          settlement.effectiveGasPrice < baseFeePerGas! + maxPriorityFee
            ? settlement.effectiveGasPrice
            : baseFeePerGas! + maxPriorityFee;
        logger.info(`Relayer received ${received} for a settlement that used ${settlement.gasUsed} gas`);
        expect(received).toBeGreaterThan(PROCESSOR_TIP);
        expect(received).toBe(PROCESSOR_TIP + gasCostInToken(modeledGas, cappedGasPrice));
        // The subsidy pays for no more gas than the settlement used.
        expect(modeledGas).toBeLessThanOrEqual(settlement.gasUsed);
        expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(DEPOSIT_AMOUNT - PROCESSOR_TIP - PROVER_TIP);
      } finally {
        await relayer.stop();
      }
    },
    TIMEOUT,
  );
});
