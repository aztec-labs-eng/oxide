// End-to-end test for the frozen-deposit-refund escape route. Exercises the *real*
// `FrozenDepositRefundVerifier.sol::HonkVerifier` against a frozen archive:
// a depositor whose L1->L2 deposit message was never claimed on L2 before freeze should be
// able to recover their locked L1 ERC20 via `OxidePortal.refundFrozenDeposit`. A depositor
// whose deposit *was* claimed on L2 cannot use this route — the claim nullifier is in the L2
// nullifier tree at the freeze archive, so proof generation fails before any L1 call.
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

// The suite beforeAll deploys two fully-registered portals and proves several epochs; on 2-core CI
// runners that exceeds the default budget.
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

  // Deposit handles + their message secrets, captured in beforeAll and used by individual tests below.
  let aliceDepositOnA: DepositResult;
  let bobDepositOnA: DepositResult;
  let carolDepositOnB: DepositResult;
  let aliceSecret: Fr;
  let bobSecret: Fr;
  let carolSecret: Fr;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // 3 funded accounts: Alice (claims), Bob (leaves unclaimed on portal A), Carol (leaves unclaimed on portal B).
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 3 });
    factory = new PortalFactory(rollupSetup);

    // Portal A holds Alice + Bob; portal B is independent and holds Carol. The two portals share
    // the same TEE signer so the cross-portal attack tests aren't trivially gated by per-portal
    // TEE registration (same shape as `e2e_oxide_escape`).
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

    // Pull all three deposit messages into the L2 inbox tree so the freeze archive (once we wait
    // for proving) contains them. Bob's and Carol's stay in the tree forever — those are the
    // frozen deposits the test is about. Alice's gets consumed below by her lazy-claiming transfer.
    await rollupSetup.makeInboxMessageConsumable(
      aliceDepositOnA.event!.messageKey,
      bobDepositOnA.event!.messageKey,
      carolDepositOnB.event!.messageKey,
    );

    logger.info(
      'Alice consumes her portal A deposit via a lazy-claiming transfer (so her claim nullifier lands in the L2 nullifier tree)',
    );
    await portalA.storeUnclaimedDeposit(alice, ALICE_DEPOSIT_AMOUNT, aliceSecret, aliceDepositOnA.event!.leafIndex);
    const aliceClaimReceipt = await portalA.transfer(alice, bob, ALICE_TRANSFER_AMOUNT);

    // Sanity: L1 escrow holds everything; the L2 spend consumed Alice's deposit message (its
    // public-side balance check is irrelevant here — what matters is the L2 nullifier tree state).
    expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
    expect(await portalB.getPortalBalance()).toBe(CAROL_DEPOSIT_AMOUNT);
    expect(await portalA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT - ALICE_TRANSFER_AMOUNT);

    // Wait until Alice's L2 claim is in a proven checkpoint — this also proves all earlier blocks,
    // including the ones the message-tree update for every deposit message landed in. The freeze
    // archive will therefore include Bob's and Carol's deposit messages in `l1ToL2MessageTree`.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(aliceClaimReceipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob cannot refundFrozenDeposit from portal A before it is frozen',
    async () => {
      // Pre-freeze the L1 portal must reject with `NotFrozen()` — the escape route only opens after
      // `freeze()`. Building a proof against the rollup's current archive isn't useful pre-freeze
      // because `refundFrozenDeposit` always verifies against `$freezeArchive`, which is zero
      // before freeze; submission via the portal helper would hit the guard first.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/NotFrozen|Portal not frozen/);

      // L1 escrow untouched.
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'Bob recovers his frozen deposit from portal A via refundFrozenDeposit once it freezes',
    async () => {
      // Freeze portal A. The freeze captures the rollup's current proven archive — which includes
      // Bob's deposit message (`makeInboxMessageConsumable` merged it pre-proving) but not the
      // claim nullifier (Bob never stored nor spent his deposit on L2).
      await portalA.freeze();

      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

      logger.info('Submitting refundFrozenDeposit for Bob with a real proof + signature');
      const l1Block = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
      await portalA.refundFrozenDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        messageSecret: bobSecret,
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

      // Bob's L1 recipient received the locked amount; the portal's balance dropped by exactly that.
      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same frozen-deposit refund to drain twice',
    async () => {
      // The previous test already burned Bob's claim-nullifier slot in `$isRefundNullifierSpent`.
      // A second submission with the same (messageSecret, l2Recipient, amount, messageLeafIndex)
      // recomputes the same siloed nullifier, and the L1 portal rejects with
      // `RefundNullifierAlreadySpent`.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/RefundNullifierAlreadySpent/);

      // Bob's L1 balance unchanged; portal escrow unchanged.
      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use frozen-deposit-refund because her deposit was already claimed on L2',
    async () => {
      // Alice's deposit was claimed in the test setup — her claim nullifier lives in the L2
      // nullifier tree at the freeze archive. The escape circuit requires a *non*-inclusion
      // witness for that nullifier; the node can't produce one (it returns the leaf itself as the
      // low-leaf, and the `nullifier < target` check the circuit/signer runs fails), so the
      // helper rejects client-side — there's no proof an attacker could mint that the L1 verifier
      // would accept.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          messageSecret: aliceSecret,
          l2Recipient: alice,
          messageKey: aliceDepositOnA.event!.messageKey,
          messageLeafIndex: aliceDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();

      // No funds moved — Alice's L1 recipient is still empty.
      expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Carol recovers her frozen deposit from portal B independently of portal A',
    async () => {
      // Independent portal: freeze portal B (which has only Carol's frozen deposit) and refund.
      // Same flow as Bob on portal A; this also confirms the helper isn't accidentally bound to
      // portal-A-specific state.
      await portalB.freeze();

      expect(await portalB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(0n);
      expect(await portalB.getPortalBalance()).toBe(CAROL_DEPOSIT_AMOUNT);

      await portalB.refundFrozenDeposit({
        l1Recipient: CAROL_L1_RECIPIENT,
        amount: CAROL_DEPOSIT_AMOUNT,
        messageSecret: carolSecret,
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
    'a wrong (amount, messageSecret) tuple recomputes to a different message and is rejected',
    async () => {
      // The bond between (messageSecret, l2Recipient, amount, messageLeafIndex) and the message
      // hash is what gates this route: tampering with any of them recomputes a different
      // recipient hash + content hash + message hash, which is then NOT in the inbox tree at the
      // freeze archive. The helper rejects client-side; an attacker can't construct a witness.
      const wrongAmount = BOB_DEPOSIT_AMOUNT + 1n;
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: wrongAmount, // mutated
          messageSecret: bobSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();
    },
    TIMEOUT,
  );
});
