// End-to-end test for the frozen-deposit-refund escape route. Exercises the *real*
// `FrozenDepositRefundVerifier.sol::HonkVerifier` against a frozen archive:
// a depositor whose L1->L2 deposit message was never spent on L2 before freeze should be
// able to recover their locked L1 ERC20 via `OxidePortal.refundFrozenDeposit`. A depositor
// whose deposit *was* spent on L2 cannot use this route — the deposit-message nullifier is in
// the L2 nullifier tree at the freeze archive, so proof generation fails before any L1 call.
import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

import { MAX_FROZEN_DEPOSITS_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { jest } from '@jest/globals';

import type { DepositHandle, Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { logRefundGas } from './test_utils/portal/refund_gas.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;

const ALICE_DEPOSIT_AMOUNT = 1500n; // Alice's deposit is spent on L2 → not eligible for frozen-deposit-refund.
const ALICE_TRANSFER_AMOUNT = 100n; // Spent by Alice's transfer that consumes her deposit message.
const BOB_DEPOSIT_AMOUNT = 700n; // Bob never spends → eligible.
const CAROL_DEPOSIT_AMOUNT = 250n; // Carol's deposit on portal B; never spent → eligible.
// Dave's deposits on portal A, one per slot of the circuit; never spent → eligible as one full batch.
const DAVE_DEPOSIT_AMOUNTS = Array.from({ length: MAX_FROZEN_DEPOSITS_PER_REFUND }, (_, i) => 10n * BigInt(i + 1));
const DAVE_DEPOSIT_TOTAL = DAVE_DEPOSIT_AMOUNTS.reduce((sum, amount) => sum + amount, 0n);

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL_L1_RECIPIENT = EthAddress.fromString(`0x${'ca401'.padStart(40, '0')}`);
const DAVE_L1_RECIPIENT = EthAddress.fromString(`0x${'da4e'.padStart(40, '0')}`);

describe('e2e_frozen_deposit_refund', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let portalA: Portal;
  let portalB: Portal;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;
  let dave: AztecAddress;

  // Deposit handles, captured in beforeAll and used by individual tests below.
  let aliceDepositOnA: DepositHandle;
  let bobDepositOnA: DepositHandle;
  let carolDepositOnB: DepositHandle;
  let daveDepositsOnA: DepositHandle[];

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // 4 funded accounts: Alice (spends), Bob (leaves unspent on portal A), Carol (leaves unspent on portal B), Dave
    // (leaves a full batch of deposits unspent on portal A).
    rollupSetup = await RollupSetup.create({ accounts: { amount: 4 } });
    factory = new PortalFactory(rollupSetup);

    // Portal A holds Alice + Bob; portal B is independent and holds Carol. The two portals share
    // the same TEE signer so the cross-portal attack tests aren't trivially gated by per-portal
    // TEE registration (same shape as `e2e_oxide_escape`).
    portalA = await factory.deployPortal({
      mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL,
    });
    portalB = await factory.deployPortal({ mintAmount: CAROL_DEPOSIT_AMOUNT, signer: portalA.signer });
    ({ accounts } = rollupSetup.context);
    [alice, bob, carol, dave] = accounts;

    logger.info('Alice deposits to portal A (will be spent)');
    aliceDepositOnA = await portalA.depositFor(alice, ALICE_DEPOSIT_AMOUNT);
    logger.info('Bob deposits to portal A (will be left unspent)');
    bobDepositOnA = await portalA.depositFor(bob, BOB_DEPOSIT_AMOUNT);
    logger.info('Carol deposits to portal B (will be left unspent)');
    carolDepositOnB = await portalB.depositFor(carol, CAROL_DEPOSIT_AMOUNT);
    logger.info(`Dave makes ${MAX_FROZEN_DEPOSITS_PER_REFUND} deposits to portal A (will be left unspent)`);
    daveDepositsOnA = [];
    for (const amount of DAVE_DEPOSIT_AMOUNTS) {
      daveDepositsOnA.push(await portalA.depositFor(dave, amount));
    }

    // Pull all three deposit messages into the L2 inbox tree so the freeze archive (once we wait
    // for proving) contains them. Bob's and Carol's stay in the tree forever — those are the
    // frozen deposits the test is about. Alice's gets consumed below by her transfer.
    await rollupSetup.makeInboxMessageConsumable(
      aliceDepositOnA.messageKey,
      bobDepositOnA.messageKey,
      carolDepositOnB.messageKey,
      ...daveDepositsOnA.map(deposit => deposit.messageKey),
    );

    logger.info(
      'Alice consumes her portal A deposit via a transfer (so her deposit-message nullifier lands in the L2 nullifier tree)',
    );
    await portalA.store(aliceDepositOnA);
    const aliceSpendReceipt = await portalA.transfer(alice, bob, ALICE_TRANSFER_AMOUNT);

    // Sanity: L1 escrow holds everything; the L2 spend consumed Alice's deposit message (its
    // public-side balance check is irrelevant here — what matters is the L2 nullifier tree state).
    expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL);
    expect(await portalB.getPortalBalance()).toBe(CAROL_DEPOSIT_AMOUNT);
    expect(await portalA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT - ALICE_TRANSFER_AMOUNT);

    // Wait until Alice's L2 spend is in a proven checkpoint — this also proves all earlier blocks,
    // including the ones the message-tree update for every deposit message landed in. The freeze
    // archive will therefore include Bob's and Carol's deposit messages in `l1ToL2MessageTree`.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(aliceSpendReceipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob cannot refundFrozenDeposit from portal A before it is frozen',
    async () => {
      // The refund escape route only opens after `freeze()`. `refundFrozenDeposit` always verifies against
      // `$freezeArchive`, which is zero before freeze, so the client rejects while resolving that zero archive —
      // before any L1 submission. (Were it submitted, the portal would revert with `NotFrozen()`.)
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobDepositOnA.sharedSecretSalt,
          l2Recipient: bob,
          messageKey: bobDepositOnA.messageKey,
          messageLeafIndex: bobDepositOnA.messageLeafIndex,
        }),
      ).rejects.toThrow(/NotFrozen|Portal not frozen|zero archive root/);

      // L1 escrow untouched.
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL);
      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'Bob recovers his frozen deposit from portal A via refundFrozenDeposit once it freezes',
    async () => {
      // Freeze portal A. The freeze captures the rollup's current proven archive — which includes
      // Bob's deposit message (`makeInboxMessageConsumable` merged it pre-proving) but not the
      // deposit-message nullifier (Bob never stored nor spent his deposit on L2).
      await portalA.freeze();

      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL);

      logger.info('Submitting refundFrozenDeposit for Bob with a real proof + signature');
      const l1Block = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
      await portalA.refundFrozenDeposit({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        sharedSecretSalt: bobDepositOnA.sharedSecretSalt,
        l2Recipient: bob,
        messageKey: bobDepositOnA.messageKey,
        messageLeafIndex: bobDepositOnA.messageLeafIndex,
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
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same frozen-deposit refund to drain twice',
    async () => {
      // The previous test already burned Bob's deposit-nullifier slot in `$isRefundNullifierSpent`.
      // A second submission with the same (sharedSecretSalt, l2Recipient, amount, messageLeafIndex)
      // recomputes the same siloed nullifier, and the L1 portal rejects with
      // `RefundNullifierAlreadySpent`.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          sharedSecretSalt: bobDepositOnA.sharedSecretSalt,
          l2Recipient: bob,
          messageKey: bobDepositOnA.messageKey,
          messageLeafIndex: bobDepositOnA.messageLeafIndex,
        }),
      ).rejects.toThrow(/RefundNullifierAlreadySpent/);

      // Bob's L1 balance unchanged; portal escrow unchanged.
      expect(await portalA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use frozen-deposit-refund because her deposit was already spent on L2',
    async () => {
      // Alice's deposit was spent in the test setup, so the frozen nullifier tree holds her deposit
      // nullifier. The node refuses to give a non-membership witness for it, so the refund stops
      // before the TEE or the circuit sees it. The signer and circuit tests cover a claim that
      // does not come from the node.
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          sharedSecretSalt: aliceDepositOnA.sharedSecretSalt,
          l2Recipient: alice,
          messageKey: aliceDepositOnA.messageKey,
          messageLeafIndex: aliceDepositOnA.messageLeafIndex,
        }),
      ).rejects.toThrow(/Cannot prove nullifier non-inclusion: nullifier \d+ already exists in the tree/);

      // No funds moved — Alice's L1 recipient is still empty.
      expect(await portalA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT + DAVE_DEPOSIT_TOTAL);
    },
    TIMEOUT,
  );

  it(
    'Dave recovers a full batch of frozen deposits from portal A in one refundFrozenDeposit',
    async () => {
      // Portal A froze in an earlier test. Every deposit of Dave's fills one slot of the circuit, so no slot is padding:
      // one proof, one TEE signature and one L1 transaction refund all of them.
      expect(daveDepositsOnA).toHaveLength(MAX_FROZEN_DEPOSITS_PER_REFUND);
      expect(await portalA.getPublicTokenBalance(DAVE_L1_RECIPIENT)).toBe(0n);

      const l1Block = await rollupSetup.context.deployL1ContractsValues.l1Client.getBlockNumber();
      await portalA.refundFrozenDeposits({
        l1Recipient: DAVE_L1_RECIPIENT,
        l2Recipient: dave,
        deposits: daveDepositsOnA,
      });
      await logRefundGas(
        rollupSetup.context.deployL1ContractsValues.l1Client,
        portalA.portal.address,
        l1Block,
        `refundFrozenDeposit (${MAX_FROZEN_DEPOSITS_PER_REFUND} deposits)`,
        logger,
      );

      expect(await portalA.getPublicTokenBalance(DAVE_L1_RECIPIENT)).toBe(DAVE_DEPOSIT_TOTAL);
      expect(await portalA.getPortalBalance()).toBe(ALICE_DEPOSIT_AMOUNT);

      // Every deposit of the batch is spent: a refund of any one of them alone is a replay.
      await expect(
        portalA.refundFrozenDeposits({
          l1Recipient: DAVE_L1_RECIPIENT,
          l2Recipient: dave,
          deposits: [daveDepositsOnA[MAX_FROZEN_DEPOSITS_PER_REFUND - 1]!],
        }),
      ).rejects.toThrow(/RefundNullifierAlreadySpent/);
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
        sharedSecretSalt: carolDepositOnB.sharedSecretSalt,
        l2Recipient: carol,
        messageKey: carolDepositOnB.messageKey,
        messageLeafIndex: carolDepositOnB.messageLeafIndex,
      });

      expect(await portalB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(CAROL_DEPOSIT_AMOUNT);
      expect(await portalB.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'a wrong (amount, sharedSecretSalt) tuple recomputes to a different message and is rejected',
    async () => {
      const wrongAmount = BOB_DEPOSIT_AMOUNT + 1n;
      await expect(
        portalA.refundFrozenDeposit({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: wrongAmount, // mutated
          sharedSecretSalt: bobDepositOnA.sharedSecretSalt,
          l2Recipient: bob,
          messageKey: bobDepositOnA.messageKey,
          messageLeafIndex: bobDepositOnA.messageLeafIndex,
        }),
      ).rejects.toThrow(
        new RegExp(`^Deposit preimage hashes to 0x[0-9a-f]{64}, expected message key ${bobDepositOnA.messageKey}$`),
      );
    },
    TIMEOUT,
  );
});
