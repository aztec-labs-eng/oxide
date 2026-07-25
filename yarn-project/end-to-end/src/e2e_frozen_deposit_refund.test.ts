// Frozen-deposit refund against the real `FrozenDepositRefundVerifier`: a depositor whose L1->L2 deposit was
// never claimed on L2 before the freeze recovers their locked ERC20; one whose deposit was claimed cannot,
// because the deposit-message nullifier sits in the freeze archive's nullifier tree.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';

import { jest } from '@jest/globals';

import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { logRefundGas } from './test_utils/refund_gas.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 1_200_000;

const ALICE_DEPOSIT_AMOUNT = 1500n; // Alice's deposit is claimed on L2 → not eligible for frozen-deposit-refund.
const ALICE_TRANSFER_AMOUNT = 100n; // Spent by Alice's lazy-claiming transfer that consumes her deposit message.
const BOB_DEPOSIT_AMOUNT = 700n; // Bob never claims → eligible.
const CAROL_DEPOSIT_AMOUNT = 250n; // Carol's deposit on portal B; never claimed → eligible.

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL_L1_RECIPIENT = EthAddress.fromString(`0x${'ca401'.padStart(40, '0')}`);

describe('e2e_frozen_deposit_refund', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portalA: Portal;
  let portalB: Portal;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;

  let aliceDepositOnA: DepositResult;
  let bobDepositOnA: DepositResult;
  let carolDepositOnB: DepositResult;
  let aliceSecret: Fr;
  let bobSecret: Fr;
  let carolSecret: Fr;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 3 });
    factory = new PortalFactory(rollupSetup);

    // Portal A holds Alice + Bob; portal B is independent and holds Carol. Both register the same TEE signer
    // so the cross-portal cases aren't trivially gated by per-portal TEE registration.
    portalA = await factory.deployPortal({ mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT });
    portalB = await factory.deployPortal({ mintAmount: CAROL_DEPOSIT_AMOUNT, signer: portalA.signer });
    ({ accounts } = rollupSetup.context);
    [alice, bob, carol] = accounts;

    aliceSecret = Fr.random();
    bobSecret = Fr.random();
    carolSecret = Fr.random();
    logger.info('Alice deposits to portal A (will be claimed)');
    aliceDepositOnA = await portalA.deposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret);
    logger.info('Bob deposits to portal A (will be left unclaimed)');
    bobDepositOnA = await portalA.deposit(bob, BOB_DEPOSIT_AMOUNT, bobSecret);
    logger.info('Carol deposits to portal B (will be left unclaimed)');
    carolDepositOnB = await portalB.deposit(carol, CAROL_DEPOSIT_AMOUNT, carolSecret);

    // Pull all three deposit messages into the L2 inbox tree so the freeze archive contains them.
    await rollupSetup.makeInboxMessageConsumable(
      aliceDepositOnA.event!.messageKey,
      bobDepositOnA.event!.messageKey,
      carolDepositOnB.event!.messageKey,
    );

    logger.info(
      'Alice consumes her portal A deposit via a lazy-claiming transfer (so her deposit-message nullifier lands in the L2 nullifier tree)',
    );
    await portalA.storeUnclaimedDeposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret, aliceDepositOnA.event!.leafIndex);
    const aliceClaimReceipt = await portalA.transfer(alice, bob, ALICE_TRANSFER_AMOUNT);

    expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
    expect(await portalB.getPortalBalance()).toBe(CAROL_DEPOSIT_AMOUNT);
    expect(await portalA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT - ALICE_TRANSFER_AMOUNT);

    // Proving Alice's claim also proves every earlier block, so the freeze archive picks up Bob's and
    // Carol's deposit messages along with it.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(aliceClaimReceipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob cannot refundFrozenDeposit from portal A before it is frozen',
    async () => {
      // The refund verifies against the freeze archive, which is zero before the freeze, so the client
      // rejects while resolving it — before any L1 submission. Submitted, the portal would revert too.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/NotFrozen|Portal not frozen|zero archive root/);

      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'Bob recovers his frozen deposit from portal A via refundFrozenDeposit once it freezes',
    async () => {
      // The captured archive holds Bob's deposit message but not its nullifier — he never claimed it.
      await portalA.freeze();

      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

      logger.info('Submitting refundFrozenDeposit for Bob with a real proof + signature');
      const l1Block = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
      await portalA.refundFrozenDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        sharedSecretSalt: bobSecret,
        l2Recipient: bob,
        messageKey: bobDepositOnA.event!.messageKey,
        messageLeafIndex: bobDepositOnA.event!.leafIndex,
      });
      await logRefundGas(
        rollupSetup.context.deployL1ContractsValues.l1Client,
        portalA.portal.address,
        l1Block,
        'refundFrozenDeposit',
        logger,
      );

      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same frozen-deposit refund to drain twice',
    async () => {
      // The same `(sharedSecretSalt, l2Recipient, amount, messageLeafIndex)` recomputes the siloed nullifier
      // the previous test already spent.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/RefundNullifierAlreadySpent/);

      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use frozen-deposit-refund because her deposit was already claimed on L2',
    async () => {
      // Her deposit-message nullifier is in the freeze archive's nullifier tree, and the circuit needs a
      // non-inclusion witness for it. The node cannot produce one, so no proof exists to submit.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          sharedSecretSalt: aliceSecret,
          l2Recipient: alice,
          messageKey: aliceDepositOnA.event!.messageKey,
          messageLeafIndex: aliceDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();

      expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Carol recovers her frozen deposit from portal B independently of portal A',
    async () => {
      // Same flow as Bob on portal A, on a portal that never held Alice's or Bob's state.
      await portalB.freeze();

      expect(await portalB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(0n);
      expect(await portalB.getPortalBalance()).toBe(CAROL_DEPOSIT_AMOUNT);

      await portalB.refundFrozenDeposit({
        l1Recipient: CAROL_L1_RECIPIENT,
        amount: CAROL_DEPOSIT_AMOUNT,
        sharedSecretSalt: carolSecret,
        l2Recipient: carol,
        messageKey: carolDepositOnB.event!.messageKey,
        messageLeafIndex: carolDepositOnB.event!.leafIndex,
      });

      expect(await portalB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(CAROL_DEPOSIT_AMOUNT);
      expect(await portalB.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'a wrong (amount, sharedSecretSalt) tuple recomputes to a different message and is rejected',
    async () => {
      // The message hash is what gates this route: tampering with any of `(sharedSecretSalt, l2Recipient,
      // amount, messageLeafIndex)` yields a hash that is not in the inbox tree at the freeze archive.
      const wrongAmount = BOB_DEPOSIT_AMOUNT + 1n;
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: wrongAmount, // mutated
          sharedSecretSalt: bobSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();
    },
    TIMEOUT,
  );
});
