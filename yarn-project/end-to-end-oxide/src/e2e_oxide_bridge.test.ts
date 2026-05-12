// End-to-end deposit -> claim -> transfer -> withdraw lifecycle for the oxide bridge, exercised in
// three scenarios: a normal L2 -> L1 withdrawal, the same withdrawal claimed after a freeze (via
// `withdrawPendingMessage`), and a forced exit of the frozen notes themselves (`withdrawFrozenNotes`
// with a real escape-door proof).
import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { BridgeFactory } from './test_utils/bridge_factory.js';
import { buildEscapeProofAndSign } from './test_utils/bridge_helpers.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

// Bob's L1 payout goes to a distinct address so the end-state ERC20 balance check attributes the
// withdraw to Bob (Anvil's default account funded the deposit).
const BOB_L1_RECIPIENT = EthAddress.fromString('0x' + '0'.repeat(39) + '2');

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
  let aztecNode: AztecNode;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    factory = new BridgeFactory(rollupSetup);
    ({ accounts, aztecNode } = rollupSetup.context);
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
      const { sharedSecret, messageLeafIndex, messageKey } = await bridge.deposit(alice, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await bridge.claim(alice, DEPOSIT_AMOUNT, sharedSecret, messageLeafIndex, messageKey);
      expect(await bridge.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getPrivateBalance(bob)).toBe(0n);
      expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

      logger.info('Alice transfers to Bob on L2');
      const transferResult = await bridge.transfer(alice, bob, DEPOSIT_AMOUNT);
      expect(await bridge.getPrivateBalance(alice)).toBe(0n);
      expect(await bridge.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);

      const bobBalanceBefore = await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT);

      if (scenario === BridgeExitScenario.FrozenNotes) {
        // Forced-exit path: wait for the transfer to be proven so the freeze captures an archive
        // that includes Bob's note, freeze the bridge, then submit a real escape-door proof for Bob
        // via `withdrawFrozenNotes`.
        logger.info('Waiting for transfer to be proven');
        await rollupSetup.waitForReceiptProven(transferResult.receipt);
        logger.info('Freezing TEEPortal');
        await bridge.freeze();

        const { proof, finalization } = await buildEscapeProofAndSign(bridge, aztecNode, bob, BOB_L1_RECIPIENT, {
          amount: DEPOSIT_AMOUNT,
        });

        logger.info('Submitting TEEPortal.withdrawFrozenNotes with real proof + verifier');
        await bridge.withdrawFrozenNotes(BOB_L1_RECIPIENT, DEPOSIT_AMOUNT, finalization, proof);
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
    'L1 Alice deposits, then claims + transfers to Bob in one tx — a transient pair is squashed',
    async () => {
      const bridge = await factory.deployBridge({ mintAmount: DEPOSIT_AMOUNT });
      const { sharedSecret, messageLeafIndex, messageKey } = await bridge.deposit(alice, DEPOSIT_AMOUNT);
      await rollupSetup.makeInboxMessageConsumable(messageKey);

      // `collectTokenEffects` squashes Alice's create+nullify pair, so the TEE only signs Bob's
      // note. A zero-filled signature capsule is supplied for the squashed-out (transient)
      // insertion so `claim`'s strict-mode `load_signature` still finds something — the note
      // never lands in anyone's PXE so `validate_note` never runs.
      await bridge.claimAndTransfer(alice, bob, DEPOSIT_AMOUNT, sharedSecret, messageLeafIndex, messageKey);

      expect(await bridge.getPrivateBalance(alice)).toBe(0n);
      expect(await bridge.getPrivateBalance(bob)).toBe(DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );
});
