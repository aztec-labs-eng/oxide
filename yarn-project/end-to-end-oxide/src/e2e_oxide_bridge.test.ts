// End-to-end deposit -> claim -> transfer -> withdraw lifecycle for the oxide bridge, exercised in
// three scenarios: a normal L2 -> L1 withdrawal, the same withdrawal claimed after a freeze (via
// `withdrawPendingMessage`), and a forced exit of the frozen notes themselves (`withdrawFrozenNotes`
// with a real escape-door proof).
import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { getForcedExitCandidates } from '@oxide/oxide-client/forced_exit.js';

import { jest } from '@jest/globals';

import { Bridge } from './test_utils/bridge.js';
import { BridgeFactory } from './test_utils/bridge_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

// Distinct L1 recipients so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

const BridgeExitScenario = {
  NormalWithdraw: 'normal-withdraw',
  FrozenWithdraw: 'frozen-withdraw',
  FrozenNotes: 'frozen-notes',
} as const;

type BridgeExitScenario = (typeof BridgeExitScenario)[keyof typeof BridgeExitScenario];

const bridgeExitCases: { name: string; scenario: BridgeExitScenario }[] = [
  {
    name: 'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob withdraws to L1 Bob',
    scenario: BridgeExitScenario.NormalWithdraw,
  },
  {
    name: 'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob claims after freeze',
    scenario: BridgeExitScenario.FrozenWithdraw,
  },
  {
    name: 'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob withdraws frozen notes after freeze',
    scenario: BridgeExitScenario.FrozenNotes,
  },
];

describe('e2e_oxide_bridge', () => {
  let rollupSetup: RollupSetup;
  let factory: BridgeFactory;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new BridgeFactory(rollupSetup);
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it.each(bridgeExitCases)(
    '$name',
    async ({ scenario }) => {
      // Each scenario gets its own bridge so the freeze/withdraw paths don't bleed across tests.
      const bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });
      expect(await bridge.getPrivateBalance(alice)).toBe(0n);
      expect(await bridge.getBridgeBalance()).toBe(0n);

      logger.info('Alice deposits and claims');
      const { sharedSecret, event } = await bridge.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await bridge.claim(alice, DEPOSIT_AMOUNT, sharedSecret, messageLeafIndex, messageKey);
      expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getPrivateBalance(bob)).toBe(0n);
      expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

      logger.info('Alice transfers to Bob on L2');
      const transferReceipt = await bridge.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await bridge.getPrivateBalance(alice)).toBe(0n);
      expect(await bridge.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

      const bobBalanceBefore = await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT);

      if (scenario === BridgeExitScenario.FrozenNotes) {
        // Forced-exit path: wait for the transfer to be proven so the freeze captures an archive
        // that includes Bob's note, freeze the bridge, then submit a real escape-door proof for Bob
        // via `withdrawFrozenNotes`.
        logger.info('Waiting for transfer to be proven');
        await rollupSetup.waitForReceiptProven(transferReceipt);
        logger.info('Freezing TEEPortal');
        await bridge.freeze();

        const bobNotes = await getForcedExitCandidates(bridge.contract, bob);
        expect(bobNotes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n)).toBe(DEPOSIT_AMOUNT);

        logger.info('Submitting TEEPortal.withdrawFrozenNotes with real proof + verifier');
        await bridge.withdrawFrozenNotes(bob, BOB_L1_RECIPIENT, bobNotes);
      } else {
        // Normal / frozen-withdraw path: Bob initiates a regular L2 -> L1 withdrawal, then either
        // submits it normally or freezes the bridge first and reuses `withdrawPendingMessage`.
        const initiation = await bridge.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
        // Wait for the withdraw block to be proven: in the frozen-withdraw path it MUST land
        // before `freeze()` so the captured archive includes the withdraw (otherwise the operation's
        // anchor block isn't in the freeze archive); in the normal path the outbox witness lookup
        // inside `completeWithdraw` would otherwise spin until it times out.
        logger.info('Waiting for withdraw to be proven');
        await rollupSetup.waitForReceiptProven(initiation.receipt);

        expect(await bridge.getPrivateBalance(bob)).toBe(0n);
        expect(await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobBalanceBefore);

        if (scenario === BridgeExitScenario.FrozenWithdraw) {
          logger.info('Freezing TEEPortal');
          await bridge.freeze();
          await bridge.completeFrozenWithdraw(initiation, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
        } else {
          await bridge.completeWithdraw(initiation, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
        }
      }

      // Verify the L1 balance of the recipient and the bridge balance after the withdrawal.
      expect((await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'third-party finalizer reads publish_withdrawal log + drives TEEPortal.withdraw from just the burn tx hash',
    async () => {
      // Same on-chain effect as the normal-withdraw scenario above, but the L1 finalize is driven by
      // `l1Ops.withdrawPublished` — which only consumes the burn tx hash, fetches the published
      // withdrawal log out of L2, and reconstructs the TEE-signed finalization. Exercises the path a
      // third-party finalizer (no access to the burner's in-memory `WithdrawInitiation`) would take.
      const bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });

      logger.info('Alice deposits, claims, and withdraws directly to her own L1 recipient');
      const { sharedSecret, event } = await bridge.deposit(alice, DEPOSIT_AMOUNT);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await bridge.claim(alice, DEPOSIT_AMOUNT, sharedSecret, messageLeafIndex, messageKey);

      const aliceL1Before = await bridge.getPublicTokenBalance(ALICE_L1_RECIPIENT);

      const initiation = await bridge.withdraw(alice, ALICE_L1_RECIPIENT, DEPOSIT_AMOUNT);
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      // Only the burn tx hash is passed through — `completeWithdrawPublished` rebuilds everything
      // else from on-chain state, including the exit signature.
      logger.info('Finalising via withdrawPublished (burn tx hash only)');
      await bridge.completeWithdrawPublished(initiation.receipt.txHash);

      expect((await bridge.getPublicTokenBalance(ALICE_L1_RECIPIENT)) - aliceL1Before).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(0n);
    },
    TIMEOUT,
  );

  describe('Multiple operations in a single tx', () => {
    describe('without squashing', () => {
      let bridge: Bridge;

      beforeAll(async () => {
        bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });
      });

      it('Alice claims 2 deposits in one tx', async () => {
        const DEPOSIT_AMOUNT_0 = 123n;
        const DEPOSIT_AMOUNT_1 = 45n;

        const deposit0 = await bridge.deposit(alice, DEPOSIT_AMOUNT_0);
        await rollupSetup.makeInboxMessageConsumable(deposit0.event!.messageKey);

        const deposit1 = await bridge.deposit(alice, DEPOSIT_AMOUNT_1);
        await rollupSetup.makeInboxMessageConsumable(deposit1.event!.messageKey);

        expect(await bridge.getPrivateBalance(alice)).toBe(0n);

        await bridge
          .claimOps(
            alice,
            DEPOSIT_AMOUNT_0,
            deposit0.sharedSecret,
            deposit0.event!.leafIndex,
            deposit0.event!.messageKey,
          )
          .claimOps(
            alice,
            DEPOSIT_AMOUNT_1,
            deposit1.sharedSecret,
            deposit1.event!.leafIndex,
            deposit1.event!.messageKey,
          )
          .submit(alice);

        expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT_0 + DEPOSIT_AMOUNT_1);
      });
    });

    describe('with squashing', () => {
      let bridge: Bridge;

      const ALICE_DEPOSIT_AMOUNT = 400n;
      const BOB_DEPOSIT_AMOUNT = DEPOSIT_AMOUNT - ALICE_DEPOSIT_AMOUNT;
      const TRANSFER_AMOUNT = 150n;

      beforeAll(async () => {
        bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });
      });

      it(
        'L1 Alice deposits, then claims + transfers to Bob in one tx — a transient pair is squashed',
        async () => {
          const { sharedSecret, event } = await bridge.deposit(alice, ALICE_DEPOSIT_AMOUNT);
          const { leafIndex: messageLeafIndex, messageKey } = event!;
          await rollupSetup.makeInboxMessageConsumable(messageKey);

          // `collectTokenEffects` squashes Alice's create+nullify pair, so the TEE only signs Bob's
          // note. A zero-filled signature capsule is supplied for the squashed-out (transient)
          // insertion so `claim`'s strict-mode `load_signature` still finds something — the note
          // never lands in anyone's PXE so `validate_note` never runs.
          await bridge
            .claimOps(alice, ALICE_DEPOSIT_AMOUNT, sharedSecret, messageLeafIndex, messageKey)
            .transferOps(alice, bob, TRANSFER_AMOUNT)
            .submit(alice);

          expect(await bridge.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT - TRANSFER_AMOUNT);
          expect(await bridge.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT);
          expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
        },
        TIMEOUT,
      );

      it('follow-up: Alice can spend the change note', async () => {
        await bridge.transfer(alice, bob, ALICE_DEPOSIT_AMOUNT - TRANSFER_AMOUNT);

        expect(await bridge.getPrivateBalance(alice)).toBe(0n);
        expect(await bridge.getPrivateBalance(bob)).toBe(ALICE_DEPOSIT_AMOUNT);
      });

      it('follow-up: Bob can claim the deposit and spend the two new notes', async () => {
        const WITHDRAW_AMOUNT = 123n;

        const { sharedSecret, event } = await bridge.deposit(bob, BOB_DEPOSIT_AMOUNT);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);

        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

        const initiation = await bridge
          // After claiming the deposit, Bob has a total balance of DEPOSIT_AMOUNT (ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT)
          .claimOps(bob, BOB_DEPOSIT_AMOUNT, sharedSecret, messageLeafIndex, messageKey)
          // The above deposited note will be destroyed (squashed) immediately for the withdraw or transfer below.
          .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
          .transferOps(bob, alice, DEPOSIT_AMOUNT - WITHDRAW_AMOUNT)
          .submit(bob);

        expect(await bridge.getPrivateBalance(bob)).toBe(0n);
        expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT - WITHDRAW_AMOUNT);
        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

        await rollupSetup.waitForReceiptProven(initiation.receipt);

        await bridge.completeWithdraw(initiation, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT);

        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT - WITHDRAW_AMOUNT);
      });
    });
  });
});
