// End-to-end test for the frozen-message-escape-door escape route. Exercises the *real*
// `FrozenMessageEscapeDoorVerifier.sol::HonkVerifier` against a frozen archive:
// a depositor whose L1->L2 deposit message was never claimed on L2 before freeze should be
// able to recover their locked L1 ERC20 via `TEEPortal.withdrawFrozenMessage`. A depositor
// whose deposit *was* claimed on L2 cannot use this route — the claim nullifier is in the L2
// nullifier tree at the freeze archive, so proof generation fails before any L1 call.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';

import { jest } from '@jest/globals';

import type { Bridge } from './test_utils/bridge.js';
import { BridgeFactory } from './test_utils/bridge_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const ALICE_DEPOSIT_AMOUNT = 1500n; // Alice claims hers on L2 → not eligible for frozen-message-escape-door.
const BOB_DEPOSIT_AMOUNT = 700n; // Bob never claims → eligible.
const CAROL_DEPOSIT_AMOUNT = 250n; // Carol's deposit on bridge B; never claimed → eligible.

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL_L1_RECIPIENT = EthAddress.fromString(`0x${'ca401'.padStart(40, '0')}`);

describe('e2e_frozen_message_escape_door', () => {
  let rollupSetup: RollupSetup;
  let factory: BridgeFactory;
  let bridgeA: Bridge;
  let bridgeB: Bridge;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;

  // Deposit handles captured in beforeAll and used by individual tests below.
  let aliceDepositOnA: DepositResult;
  let bobDepositOnA: DepositResult;
  let carolDepositOnB: DepositResult;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // 3 funded accounts: Alice (claims), Bob (leaves unclaimed on bridge A), Carol (leaves unclaimed on bridge B).
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 3 });
    factory = new BridgeFactory(rollupSetup);

    // Bridge A holds Alice + Bob; bridge B is independent and holds Carol. The two bridges share
    // the same TEE signer so the cross-bridge attack tests aren't trivially gated by per-bridge
    // TEE registration (same shape as `e2e_oxide_escape`).
    bridgeA = await factory.deployBridge({ mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT });
    bridgeB = await factory.deployBridge({ mintAmount: CAROL_DEPOSIT_AMOUNT, signer: bridgeA.signer });
    ({ accounts } = rollupSetup.context);
    [alice, bob, carol] = accounts;

    logger.info('Alice deposits to bridge A (will be claimed)');
    aliceDepositOnA = await bridgeA.deposit(alice, ALICE_DEPOSIT_AMOUNT);
    logger.info('Bob deposits to bridge A (will be left unclaimed)');
    bobDepositOnA = await bridgeA.deposit(bob, BOB_DEPOSIT_AMOUNT);
    logger.info('Carol deposits to bridge B (will be left unclaimed)');
    carolDepositOnB = await bridgeB.deposit(carol, CAROL_DEPOSIT_AMOUNT);

    // Pull all three deposit messages into the L2 inbox tree so the freeze archive (once we wait
    // for proving) contains them. Bob's and Carol's stay in the tree forever — those are the
    // frozen messages the test is about. Alice's gets consumed below when she claims.
    await rollupSetup.makeInboxMessageConsumable(
      aliceDepositOnA.event!.messageKey,
      bobDepositOnA.event!.messageKey,
      carolDepositOnB.event!.messageKey,
    );

    logger.info('Alice claims her bridge A deposit on L2 (so her claim nullifier lands in the L2 nullifier tree)');
    const aliceClaimReceipt = await bridgeA.claim(
      alice,
      ALICE_DEPOSIT_AMOUNT,
      aliceDepositOnA.messageSecret,
      aliceDepositOnA.event!.leafIndex,
      aliceDepositOnA.event!.messageKey,
    );

    // Sanity: L1 escrow holds everything; the L2 contract paid Alice's note out (its public-side
    // balance check is irrelevant here — what matters is the L2 nullifier tree state).
    expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
    expect(await bridgeB.getBridgeBalance()).toBe(CAROL_DEPOSIT_AMOUNT);
    expect(await bridgeA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT);

    // Wait until Alice's L2 claim is in a proven checkpoint — this also proves all earlier blocks,
    // including the ones the message-tree update for every deposit message landed in. The freeze
    // archive will therefore include Bob's and Carol's deposit messages in `l1ToL2MessageTree`.
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(aliceClaimReceipt);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob cannot withdrawFrozenMessage from bridge A before it is frozen',
    async () => {
      // Pre-freeze the L1 portal must reject with `NotFrozen()` — the escape route only opens after
      // `freeze()`. Building a proof against the rollup's current archive isn't useful pre-freeze
      // because `withdrawFrozenMessage` always verifies against `$freezeArchive`, which is zero
      // before freeze; submission via the bridge helper would hit the guard first.
      await expect(
        bridgeA.withdrawFrozenMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobDepositOnA.messageSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/NotFrozen|Bridge not frozen/);

      // L1 escrow untouched.
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'Bob recovers his frozen message from bridge A via withdrawFrozenMessage once it freezes',
    async () => {
      // Freeze bridge A. The freeze captures the rollup's current proven archive — which includes
      // Bob's deposit message (`makeInboxMessageConsumable` merged it pre-proving) but not the
      // claim nullifier (Bob never called `claim`).
      await bridgeA.freeze();

      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

      logger.info('Submitting withdrawFrozenMessage for Bob with a real proof + signature');
      await bridgeA.withdrawFrozenMessage({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        messageSecret: bobDepositOnA.messageSecret,
        l2Recipient: bob,
        messageKey: bobDepositOnA.event!.messageKey,
        messageLeafIndex: bobDepositOnA.event!.leafIndex,
      });

      // Bob's L1 recipient received the locked amount; the portal's balance dropped by exactly that.
      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same frozen-message escape-door to drain twice',
    async () => {
      // The previous test already burned Bob's claim-nullifier slot in `$isForcedExitNullifierSpent`.
      // A second submission with the same (messageSecret, l2Recipient, amount, messageLeafIndex)
      // recomputes the same siloed nullifier, and the L1 portal rejects with
      // `ForcedExitNullifierAlreadySpent`.
      await expect(
        bridgeA.withdrawFrozenMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobDepositOnA.messageSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/ForcedExitNullifierAlreadySpent/);

      // Bob's L1 balance unchanged; portal escrow unchanged.
      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use frozen-message-escape-door because her deposit was already claimed on L2',
    async () => {
      // Alice's deposit was claimed in the test setup — her claim nullifier lives in the L2
      // nullifier tree at the freeze archive. The escape circuit requires a *non*-inclusion
      // witness for that nullifier; the node can't produce one (it returns the leaf itself as the
      // low-leaf, and the `nullifier < target` check the circuit/signer runs fails), so the
      // helper rejects client-side — there's no proof an attacker could mint that the L1 verifier
      // would accept.
      await expect(
        bridgeA.withdrawFrozenMessage({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          messageSecret: aliceDepositOnA.messageSecret,
          l2Recipient: alice,
          messageKey: aliceDepositOnA.event!.messageKey,
          messageLeafIndex: aliceDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();

      // No funds moved — Alice's L1 recipient is still empty.
      expect(await bridgeA.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Carol recovers her frozen message from bridge B independently of bridge A',
    async () => {
      // Independent bridge: freeze bridge B (which has only Carol's frozen message) and refund.
      // Same flow as Bob on bridge A; this also confirms the helper isn't accidentally bound to
      // bridge-A-specific state.
      await bridgeB.freeze();

      expect(await bridgeB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(0n);
      expect(await bridgeB.getBridgeBalance()).toBe(CAROL_DEPOSIT_AMOUNT);

      await bridgeB.withdrawFrozenMessage({
        l1Recipient: CAROL_L1_RECIPIENT,
        amount: CAROL_DEPOSIT_AMOUNT,
        messageSecret: carolDepositOnB.messageSecret,
        l2Recipient: carol,
        messageKey: carolDepositOnB.event!.messageKey,
        messageLeafIndex: carolDepositOnB.event!.leafIndex,
      });

      expect(await bridgeB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(CAROL_DEPOSIT_AMOUNT);
      expect(await bridgeB.getBridgeBalance()).toBe(0n);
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
        bridgeA.withdrawFrozenMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: wrongAmount, // mutated
          messageSecret: bobDepositOnA.messageSecret,
          l2Recipient: bob,
          messageKey: bobDepositOnA.event!.messageKey,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();
    },
    TIMEOUT,
  );
});
