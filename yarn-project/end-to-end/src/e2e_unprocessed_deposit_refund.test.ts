import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { deriveKeys } from '@aztec/stdlib/keys';

import { jest } from '@jest/globals';

import type { DepositHandle, Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { logRefundGas } from './test_utils/portal/refund_gas.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const ALICE_DEPOSIT_AMOUNT = 1500n; // Alice's deposit gets absorbed into the proven L2 message tree → not eligible.
const ALICE_TRANSFER_AMOUNT = 100n; // Spent by Alice's transfer that consumes her deposit message.
const BOB_DEPOSIT_AMOUNT = 700n; // Bob deposits post-prove → never absorbed → eligible.
// Deposit to the suite's Schnorr account: it commits to no passkey, so its refund runs in fallback-key mode.
const ESCROW_DEPOSIT_AMOUNT = 300n;

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const ESCROW_L1_RECIPIENT = EthAddress.fromString(`0x${'e5c20'.padStart(40, '0')}`);

describe('e2e_unprocessed_deposit_refund', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portal: Portal;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;

  let aliceDeposit: DepositHandle;
  let bobDeposit: DepositHandle;
  let escrowDeposit: DepositHandle;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    factory = new PortalFactory(rollupSetup);

    portal = await factory.deployPortal({
      mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + ESCROW_DEPOSIT_AMOUNT,
    });
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;

    logger.info('Alice deposits (will be absorbed into the proven L2 message tree) and stores her deposit');
    aliceDeposit = await portal.depositAndStore(alice, ALICE_DEPOSIT_AMOUNT);
    logger.info('Alice consumes her deposit by transferring');
    const aliceSpendReceipt = await portal.transfer(alice, bob, ALICE_TRANSFER_AMOUNT);

    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    expect(await portal.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT - ALICE_TRANSFER_AMOUNT);

    logger.info("Waiting for Alice's spend block to be proven");
    await rollupSetup.waitForReceiptProven(aliceSpendReceipt);

    logger.info('Bob deposits (will be left unprocessed)');
    bobDeposit = await portal.depositFor(bob, BOB_DEPOSIT_AMOUNT);

    logger.info('The Schnorr account deposits (will be left unprocessed, refunded with its fallback key)');
    escrowDeposit = await portal.depositFor(rollupSetup.schnorrAccount.address, ESCROW_DEPOSIT_AMOUNT);
    expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + ESCROW_DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob recovers his unprocessed deposit via refundUnprocessedDeposit',
    async () => {
      // Absorb the inbox subtree containing Bob's deposit while keeping it out of the proven block
      const absorbedCheckpoint = await rollupSetup.closeInboxCheckpointFor(bobDeposit.messageLeafIndex);
      expect(await rollupSetup.getInboxInProgress()).toBeGreaterThan(absorbedCheckpoint);

      await portal.freeze();

      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + ESCROW_DEPOSIT_AMOUNT);

      logger.info('Submitting refundUnprocessedDeposit for Bob with a real proof + signature');
      const l1Block = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
      await portal.refundUnprocessedDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        sharedSecretSalt: bobDeposit.sharedSecretSalt,
        l2Recipient: bob,
        messageLeafIndex: bobDeposit.messageLeafIndex,
        l1BlockNumber: bobDeposit.l1BlockNumber,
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
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + ESCROW_DEPOSIT_AMOUNT);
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
          sharedSecretSalt: bobDeposit.sharedSecretSalt,
          l2Recipient: bob,
          messageLeafIndex: bobDeposit.messageLeafIndex,
          l1BlockNumber: bobDeposit.l1BlockNumber,
        }),
      ).rejects.toThrow(/RefundNullifierAlreadySpent/);

      // Bob's L1 balance unchanged; portal escrow unchanged.
      expect(await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + ESCROW_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use unprocessed-deposit-refund with her processed message',
    async () => {
      // The enclave signer and the circuit also refuse an absorbed leaf index.
      await expect(
        portal.refundUnprocessedDeposit({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          sharedSecretSalt: aliceDeposit.sharedSecretSalt,
          l2Recipient: alice,
          messageLeafIndex: aliceDeposit.messageLeafIndex,
          l1BlockNumber: aliceDeposit.l1BlockNumber,
        }),
      ).rejects.toThrow(
        `The frozen tip absorbed the deposit message at leaf index ${aliceDeposit.messageLeafIndex}, so it is not an unprocessed deposit`,
      );

      // No funds moved — Alice's L1 recipient is still empty.
      expect(await portal.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + ESCROW_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'an account with no passkey recovers its deposit with its master fallback key',
    async () => {
      // The Schnorr account stands in for a fallback-key owner: its address preimage has a zero immutables hash,
      // so it commits to no passkey and the refund runs in fallback-key mode instead.
      await portal.refundUnprocessedDeposit({
        l1Recipient: ESCROW_L1_RECIPIENT,
        amount: ESCROW_DEPOSIT_AMOUNT,
        sharedSecretSalt: escrowDeposit.sharedSecretSalt,
        l2Recipient: rollupSetup.schnorrAccount.address,
        messageLeafIndex: escrowDeposit.messageLeafIndex,
        l1BlockNumber: escrowDeposit.l1BlockNumber,
        recipient: await rollupSetup.schnorrRefundRecipient(),
      });

      expect(await portal.getPublicTokenBalance(ESCROW_L1_RECIPIENT)).toBe(ESCROW_DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'a passkey account cannot authorize a refund in fallback-key mode',
    async () => {
      // Bob's address commits to his passkey, so it does not derive from the zero immutables hash the fallback-key
      // mode uses. The builder rejects the pairing before the TEE or the circuit sees it.
      const { masterFallbackSecretKey, masterNullifierHidingSecretKey } = await deriveKeys(
        rollupSetup.fundedAccount(bob).secret,
      );

      await expect(
        portal.refundUnprocessedDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobDeposit.sharedSecretSalt,
          l2Recipient: bob,
          messageLeafIndex: bobDeposit.messageLeafIndex,
          l1BlockNumber: bobDeposit.l1BlockNumber,
          recipient: {
            l2Recipient: {
              ...rollupSetup.passkeyAccount(bob),
              authorizer: { kind: 'fallbackKey', masterFallbackSecretKey },
            },
            l2RecipientMasterNullifierHidingKey: masterNullifierHidingSecretKey,
          },
        }),
      ).rejects.toThrow(/authorization mode do not belong to this account/);
    },
    TIMEOUT,
  );
});
