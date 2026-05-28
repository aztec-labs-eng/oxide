// End-to-end deposit -> claim -> transfer -> withdraw lifecycle for the oxide bridge.
import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { Bridge } from './test_utils/bridge.js';
import { BridgeFactory } from './test_utils/bridge_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

// Distinct L1 recipients so the end-state ERC20 balance checks attribute withdraws unambiguously
// (Anvil's default account funded the deposits).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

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

  describe('One action at a time: deposit -> claim -> transfer -> withdraw', () => {
    const BridgeWithdrawalScenario = {
      NormalWithdraw: 'normal-withdraw',
      PublishedWithdraw: 'published-withdraw',
      FrozenWithdraw: 'frozen-withdraw',
    } as const;

    type BridgeWithdrawalScenario = (typeof BridgeWithdrawalScenario)[keyof typeof BridgeWithdrawalScenario];

    const bridgeWithdrawalCases: { name: string; scenario: BridgeWithdrawalScenario }[] = [
      {
        name: 'withdraws to L1 Bob',
        scenario: BridgeWithdrawalScenario.NormalWithdraw,
      },
      {
        name: 'withdraws to L1 Bob via published withdrawal',
        scenario: BridgeWithdrawalScenario.PublishedWithdraw,
      },
      {
        name: 'claims after freeze',
        scenario: BridgeWithdrawalScenario.FrozenWithdraw,
      },
    ];

    it.each(bridgeWithdrawalCases)(
      'L1 Alice deposits to L2 Alice, transfers to L2 Bob, then Bob $name',
      async ({ scenario }) => {
        // Each scenario gets its own bridge so the freeze/withdraw paths don't bleed across tests.
        const bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });
        expect(await bridge.getPrivateBalance(alice)).toBe(0n);
        expect(await bridge.getBridgeBalance()).toBe(0n);

        logger.info('Alice deposits and claims');
        const { messageSecret, event } = await bridge.deposit(alice, DEPOSIT_AMOUNT);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);
        await bridge.claim(alice, DEPOSIT_AMOUNT, messageSecret, messageLeafIndex, messageKey);
        expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
        expect(await bridge.getPrivateBalance(bob)).toBe(0n);
        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

        logger.info('Alice transfers to Bob on L2');
        await bridge.transfer(alice, bob, DEPOSIT_AMOUNT);
        expect(await bridge.getPrivateBalance(alice)).toBe(0n);
        expect(await bridge.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

        const bobBalanceBefore = await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT);

        logger.info('Bob withdraws to L1 Bob');
        const initiation = await bridge.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
        // Wait for the withdraw block to be proven: in the frozen-withdraw path it MUST land
        // before `freeze()` so the captured archive includes the withdraw (otherwise the operation's
        // anchor block isn't in the freeze archive); in the normal path the outbox witness lookup
        // inside `completeWithdraw` would otherwise spin until it times out.
        logger.info('Waiting for withdraw to be proven');
        await rollupSetup.waitForReceiptProven(initiation.receipt);

        expect(await bridge.getPrivateBalance(bob)).toBe(0n);
        expect(await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(bobBalanceBefore);

        if (scenario === BridgeWithdrawalScenario.FrozenWithdraw) {
          logger.info('Freezing TEEPortal');
          await bridge.freeze();
          await bridge.completeFrozenWithdraw(initiation, 0 /* withdrawal_index */);
        } else if (scenario === BridgeWithdrawalScenario.PublishedWithdraw) {
          // Only the burn tx hash is passed through — `completeWithdrawPublished` rebuilds everything
          // else from on-chain state, including the withdrawal signature.
          logger.info('Finalising via withdrawPublished (burn tx hash only)');
          await bridge.completeWithdrawPublished(initiation.receipt.txHash, 0 /* withdrawal_index */);
        } else {
          await bridge.completeWithdraw(initiation, 0 /* withdrawal_index */);
        }

        // Verify the L1 balance of the recipient and the bridge balance after the withdrawal.
        expect((await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT);
        expect(await bridge.getBridgeBalance()).toBe(0n);
      },
      TIMEOUT,
    );
  });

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
            deposit0.messageSecret,
            deposit0.event!.leafIndex,
            deposit0.event!.messageKey,
          )
          .claimOps(
            alice,
            DEPOSIT_AMOUNT_1,
            deposit1.messageSecret,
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
          const { messageSecret, event } = await bridge.deposit(alice, ALICE_DEPOSIT_AMOUNT);
          const { leafIndex: messageLeafIndex, messageKey } = event!;
          await rollupSetup.makeInboxMessageConsumable(messageKey);

          // `collectTokenEffects` squashes Alice's create+nullify pair, so the TEE only signs Bob's
          // note. A zero-filled signature capsule is supplied for the squashed-out (transient)
          // insertion so `claim`'s strict-mode `load_signature` still finds something — the note
          // never lands in anyone's PXE so `validate_note` never runs.
          await bridge
            .claimOps(alice, ALICE_DEPOSIT_AMOUNT, messageSecret, messageLeafIndex, messageKey)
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

        const { messageSecret, event } = await bridge.deposit(bob, BOB_DEPOSIT_AMOUNT);
        const { leafIndex: messageLeafIndex, messageKey } = event!;
        await rollupSetup.makeInboxMessageConsumable(messageKey);

        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

        const initiation = await bridge
          // After claiming the deposit, Bob has a total balance of DEPOSIT_AMOUNT (ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT)
          .claimOps(bob, BOB_DEPOSIT_AMOUNT, messageSecret, messageLeafIndex, messageKey)
          // The above deposited note will be destroyed (squashed) immediately for the withdraw or transfer below.
          .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
          .transferOps(bob, alice, DEPOSIT_AMOUNT - WITHDRAW_AMOUNT)
          .submit(bob);

        expect(await bridge.getPrivateBalance(bob)).toBe(0n);
        expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT - WITHDRAW_AMOUNT);
        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

        await rollupSetup.waitForReceiptProven(initiation.receipt);

        await bridge.completeWithdraw(initiation, 0 /* withdrawal_index */);

        expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT - WITHDRAW_AMOUNT);
      });
    });

    describe('multi-withdrawal withdraw with (recipient, amount) collision', () => {
      let bridge: Bridge;

      // Two withdraws to the same L1 recipient for the same amount in one tx. Without the
      // contract-derived per-withdrawal randomness folded into the withdraw content hash, both would
      // produce identical outbox leaves and only one could ever be finalized on L1.
      const WITHDRAW_AMOUNT = 200n;
      const DEPOSIT_AMOUNT_MULTI = WITHDRAW_AMOUNT * 2n;

      beforeAll(async () => {
        bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT_MULTI });
      });

      it(
        'Bob withdraws to L1 Bob twice in one tx with identical (recipient, amount), both finalize on L1',
        async () => {
          // Deposit + claim to give Bob enough balance for two equal withdraws.
          const { messageSecret, event } = await bridge.deposit(bob, DEPOSIT_AMOUNT_MULTI);
          const { leafIndex: messageLeafIndex, messageKey } = event!;
          await rollupSetup.makeInboxMessageConsumable(messageKey);
          await bridge.claim(bob, DEPOSIT_AMOUNT_MULTI, messageSecret, messageLeafIndex, messageKey);

          const bobBalanceBefore = await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT);

          // Two withdrawals, identical (recipient, amount). The contract's `next_randomness` makes the
          // resulting L2->L1 message hashes distinct, so each can land its own outbox leaf and be
          // finalized independently.
          const initiation = await bridge
            .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
            .withdrawOps(bob, BOB_L1_RECIPIENT, WITHDRAW_AMOUNT)
            .submit(bob);

          expect(initiation.tokenOperation.withdrawals.length).toBe(2);
          expect(
            initiation.tokenOperation.withdrawals[0].randomness.equals(
              initiation.tokenOperation.withdrawals[1].randomness,
            ),
          ).toBe(false);

          await rollupSetup.waitForReceiptProven(initiation.receipt);

          await bridge.completeWithdraw(initiation, 0 /* withdrawal_index */);
          await bridge.completeWithdraw(initiation, 1 /* withdrawal_index */);

          expect((await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT_MULTI);
          expect(await bridge.getBridgeBalance()).toBe(0n);
        },
        TIMEOUT,
      );
    });
  });
});
