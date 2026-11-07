import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

import { chunkRecoveryData } from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import { jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

// A distinct L1 recipient so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// The stablecoin withdrawal executor pays this fee of every withdrawal to the beneficiary.
const WITHDRAWAL_FEE = 10n;
const FEE_BENEFICIARY = EthAddress.fromString(`0x${'fee'.padStart(40, '0')}`);

// Interdependent cases sharing one portal, run in declaration order: each spends the notes the
// previous one left behind. The frozen withdraw runs last because `freeze()` is terminal.
describe('deposit -> transfer (spending a deposit) -> transfer (spending a note) -> withdraw', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  const NORMAL_WITHDRAW = 500n;
  const SINGLE_CHUNK_WITHDRAW = 250n;
  // Paid to an executor with an arbitrary payload too large for one recovery chunk. Never finalized on L1.
  const MULTI_CHUNK_WITHDRAW = 50n;
  // Two withdrawals of one tx, paid to executors like the multi-chunk withdrawal. Never finalized on L1.
  const BATCHED_MULTI_CHUNK_WITHDRAW = 30n;
  const BATCHED_SINGLE_CHUNK_WITHDRAW = 20n;
  const UNFINALIZED_WITHDRAWALS = MULTI_CHUNK_WITHDRAW + BATCHED_MULTI_CHUNK_WITHDRAW + BATCHED_SINGLE_CHUNK_WITHDRAW;
  const FROZEN_WITHDRAW = DEPOSIT_AMOUNT - NORMAL_WITHDRAW - SINGLE_CHUNK_WITHDRAW - UNFINALIZED_WITHDRAWALS;

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({
      mintAmount: DEPOSIT_AMOUNT,
      plainWithdrawalExecutorFee: { fee: WITHDRAWAL_FEE, beneficiary: FEE_BENEFICIARY },
    });

    logger.info('Alice deposits');
    await portal.depositAndStore(alice, DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'a transfer funded by a deposit',
    async () => {
      // Funded by the deposit, not by notes, leaving Bob the whole balance to withdraw.
      const transferResult = await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);
      expect(transferResult.tokenOperation.deposits).toHaveLength(1);
      expect(transferResult.tokenOperation.spentNotes).toHaveLength(0);
      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'a transfer funded by a note',
    async () => {
      // The deposit is already consumed, so a transfer spends Bob's note and no deposit.
      // Round-tripping it back to Bob leaves his balance intact for the withdrawals below.
      const toAlice = await portal.transferOps(bob, alice, DEPOSIT_AMOUNT).submit(bob);
      expect(toAlice.tokenOperation.spentNotes).toHaveLength(1);
      expect(toAlice.tokenOperation.deposits).toHaveLength(0);

      const backToBob = await portal.transferOps(alice, bob, DEPOSIT_AMOUNT).submit(alice);
      expect(backToBob.tokenOperation.spentNotes).toHaveLength(1);
      expect(backToBob.tokenOperation.deposits).toHaveLength(0);

      expect(await portal.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      // Only ownership moved on L2; the deposit stays locked, so the portal balance is unchanged.
      expect(await portal.getPortalBalance()).toBe(DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob withdraws via a normal withdrawal, and the executor pays the fee',
    async () => {
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);
      const beneficiaryBalanceBefore = await portal.getPublicTokenBalance(FEE_BENEFICIARY);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, NORMAL_WITHDRAW);
      // The outbox witness lookup inside `finalizeWithdrawal` spins until the initiation block is proven.
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await portal.finalizeWithdrawal(initiation, 0 /* withdrawal_index */);
      await expect(portal.finalizeWithdrawal(initiation, 0)).rejects.toThrow(/already finalized/);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(
        NORMAL_WITHDRAW - WITHDRAWAL_FEE,
      );
      expect((await portal.getPublicTokenBalance(FEE_BENEFICIARY)) - beneficiaryBalanceBefore).toBe(WITHDRAWAL_FEE);
    },
    TIMEOUT,
  );

  it(
    'Bob finalizes a withdrawal recovered in a fresh wallet',
    async () => {
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, SINGLE_CHUNK_WITHDRAW);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      // Only the initiation tx hash is passed through: a fresh PXE with Bob's keys rebuilds the withdrawal, including
      // its exact payload and withdrawal signature, from Bob's encrypted `WithdrawalRecoveryChunk` event.
      await portal.finalizeRecoveredWithdrawal(bob, initiation.receipt.txHash);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(
        SINGLE_CHUNK_WITHDRAW - WITHDRAWAL_FEE,
      );
    },
    TIMEOUT,
  );

  it(
    'Bob recovers, in a fresh wallet, a withdrawal whose recovery data spans several chunks',
    async () => {
      const userPayload = randomBytes(700);
      const { receipt, withdrawals } = await portal
        .prebuiltOps({
          kind: 'withdraw',
          from: bob,
          executor: EthAddress.random(),
          userPayload,
          amount: MULTI_CHUNK_WITHDRAW,
          proverTip: 0n,
        })
        .submit(bob);
      expect(withdrawals).toHaveLength(1);
      expect(chunkRecoveryData({ ...withdrawals[0], memo: Buffer.alloc(0) }).length).toBeGreaterThan(1);

      const recovered = await portal.recoverWithdrawals(bob, receipt.txHash);
      expect(recovered).toHaveLength(1);
      expect(recovered[0].finalizationData.userPayload.equals(userPayload)).toBe(true);
      expect(recovered[0].finalizationData.randomness.equals(withdrawals[0].finalizationData.randomness)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'Bob recovers, in a fresh wallet, two withdrawals of one tx and their memos, the first over several chunks',
    async () => {
      const userPayloads = [randomBytes(700), randomBytes(16)];
      const memos = [randomBytes(100), randomBytes(64)];
      const { receipt, withdrawals } = await portal
        .prebuiltOps(
          ...[BATCHED_MULTI_CHUNK_WITHDRAW, BATCHED_SINGLE_CHUNK_WITHDRAW].map((amount, k) => ({
            kind: 'withdraw' as const,
            from: bob,
            executor: EthAddress.random(),
            userPayload: userPayloads[k],
            amount,
            proverTip: 0n,
            recoveryMemo: memos[k],
          })),
        )
        .submit(bob);
      expect(withdrawals).toHaveLength(2);
      // Each withdrawal reads its chunks from its own capsule array.
      const recoveryData = withdrawals.map((w, k) => ({ finalizationData: w.finalizationData, memo: memos[k] }));
      expect(chunkRecoveryData(recoveryData[0]).length).toBeGreaterThan(1);
      expect(chunkRecoveryData(recoveryData[1])).toHaveLength(1);

      const recovered = await portal.recoverWithdrawals(bob, receipt.txHash);
      expect(recovered).toHaveLength(2);
      for (const [k, withdrawal] of withdrawals.entries()) {
        expect(recovered[k].finalizationData.userPayload.equals(userPayloads[k])).toBe(true);
        expect(recovered[k].finalizationData.randomness.equals(withdrawal.finalizationData.randomness)).toBe(true);
        expect(recovered[k].memo.equals(memos[k])).toBe(true);
      }
    },
    TIMEOUT,
  );

  it(
    'Bob withdraws the remaining balance to L1 Bob and claims it after a freeze',
    async () => {
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, FROZEN_WITHDRAW);
      // The initiation block MUST be proven before `freeze()` so the captured archive includes it;
      // otherwise the operation's anchor block isn't in the freeze archive.
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      logger.info('Freezing OxidePortal');
      await portal.freeze();
      await portal.finalizeWithdrawal(initiation, 0 /* withdrawal_index */);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(
        FROZEN_WITHDRAW - WITHDRAWAL_FEE,
      );
      // Every slice is withdrawn on L2; only the withdrawals to executors, which nobody finalizes, stay in the portal.
      expect(await portal.getPrivateBalance(bob)).toBe(0n);
      expect(await portal.getPortalBalance()).toBe(UNFINALIZED_WITHDRAWALS);
    },
    TIMEOUT,
  );
});
