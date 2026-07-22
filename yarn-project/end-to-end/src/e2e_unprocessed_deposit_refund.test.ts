import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec/foundation/retry';

import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';

import { jest } from '@jest/globals';

import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { logRefundGas } from './test_utils/refund_gas.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const SUBTREE_SIZE = 1024n;

const ALICE_DEPOSIT_AMOUNT = 1500n; // Alice's deposit gets absorbed into the proven L2 message tree → not eligible.
const ALICE_TRANSFER_AMOUNT = 100n; // Spent by Alice's lazy-claiming transfer that consumes her deposit message.
const BOB_DEPOSIT_AMOUNT = 700n; // Bob deposits post-prove → never absorbed → eligible.

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_unprocessed_deposit_refund', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portal: Portal;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;

  let aliceDeposit: DepositResult;
  let bobDeposit: DepositResult;
  let aliceSecret: Fr;
  let bobSecret: Fr;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /**
   * Absorb Inbox subtree containing `depositLeafIndex` by producing unproven L2 blocks until `inProgress` moves past
   * it.
   */
  async function absorbInboxCheckpointFor(depositLeafIndex: bigint, portal: Portal): Promise<bigint> {
    const depositCheckpoint = depositLeafIndex / SUBTREE_SIZE + 1n;
    await retryUntil(
      async () => {
        const inProgress = await portal.getInboxInProgress();
        if (inProgress > depositCheckpoint) {
          return true;
        }
        await rollupSetup.advanceL2Block();
        return false;
      },
      `inbox checkpoint ${depositCheckpoint} to close`,
      120,
      1,
    );
    return depositCheckpoint;
  }

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    factory = new PortalFactory(rollupSetup);

    portal = await factory.deployPortal({ mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT });
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;

    aliceSecret = Fr.random();
    bobSecret = Fr.random();
    logger.info('Alice deposits (will be absorbed into the proven L2 message tree)');
    aliceDeposit = await portal.deposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret);
    await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey);
    logger.info('Alice stores her deposit and consumes it by transferring');
    await portal.storeUnclaimedDeposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret, aliceDeposit.event!.leafIndex);
    const aliceClaimReceipt = await portal.transfer(alice, bob, ALICE_TRANSFER_AMOUNT);

    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    expect(await portal.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT - ALICE_TRANSFER_AMOUNT);

    logger.info("Waiting for Alice's claim block to be proven");
    await rollupSetup.waitForReceiptProven(aliceClaimReceipt);

    logger.info('Bob deposits (will be left unprocessed)');
    bobDeposit = await portal.deposit(bob, BOB_DEPOSIT_AMOUNT, bobSecret);
    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob recovers his unprocessed deposit via refundUnprocessedDeposit',
    async () => {
      // Absorb the inbox subtree containing Bob's deposit while keeping it out of the proven block
      const absorbedCheckpoint = await absorbInboxCheckpointFor(bobDeposit.event!.leafIndex, portal);
      expect(await portal.getInboxInProgress()).toBeGreaterThan(absorbedCheckpoint);

      await portal.freeze();

      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

      logger.info('Submitting refundUnprocessedDeposit for Bob with a real proof + signature');
      const l1Block = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
      await portal.refundUnprocessedDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        sharedSecretSalt: bobSecret,
        l2Recipient: bob,
        messageLeafIndex: bobDeposit.event!.leafIndex,
      });
      await logRefundGas(
        rollupSetup.context.deployL1ContractsValues.l1Client,
        portal.portal.address,
        l1Block,
        'refundUnprocessedDeposit',
        logger,
      );

      // Bob's L1 recipient received the locked amount; the portal's balance dropped by exactly that.
      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same unprocessed-deposit refund to drain twice',
    async () => {
      // A second submission with the same `(sharedSecretSalt, l2Recipient, amount, messageLeafIndex)` tuple produces the
      // same siloed nullifier the previous test already spent, so the portal rejects the replay.
      await expect(
        portal.refundUnprocessedDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobSecret,
          l2Recipient: bob,
          messageLeafIndex: bobDeposit.event!.leafIndex,
        }),
      ).rejects.toThrow(/RefundNullifierAlreadySpent/);

      // Bob's L1 balance unchanged; portal escrow unchanged.
      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use unprocessed-deposit-refund with her processed message',
    async () => {
      // Alice's deposit was absorbed into the proven L2 message tree before freeze, so the circuit's boundary check
      // rejects her leaf index and the TEE signer refuses to sign.
      await expect(
        portal.refundUnprocessedDeposit({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          sharedSecretSalt: aliceSecret,
          l2Recipient: alice,
          messageLeafIndex: aliceDeposit.event!.leafIndex,
        }),
      ).rejects.toThrow();

      // No funds moved — Alice's L1 recipient is still empty.
      expect(await portal.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );
});
