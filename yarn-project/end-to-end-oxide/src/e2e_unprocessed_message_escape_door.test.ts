// End-to-end test for the unprocessed-message-escape-door escape route. Exercises the *real*
// `UnprocessedMessageEscapeDoorVerifier.sol::HonkVerifier` against a frozen archive: a depositor
// whose L1 `deposit` landed in the L1 inbox but whose message was never absorbed into a proven L2
// block before freeze should be able to recover their locked L1 ERC20 via
// `TEEPortal.withdrawUnprocessedMessage`. A depositor whose message *was* absorbed into the L2
// message tree before freeze cannot use this route — the boundary check
// `messageLeafIndex >= next_available_leaf_index_at_tip` fails before any L1 call.
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec/foundation/retry';

import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';

import { jest } from '@jest/globals';

import type { Bridge } from './test_utils/bridge.js';
import { BridgeFactory } from './test_utils/bridge_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

const SUBTREE_SIZE = 1024n;

const ALICE_DEPOSIT_AMOUNT = 1500n; // Alice's deposit gets absorbed into the proven L2 message tree → not eligible.
const BOB_DEPOSIT_AMOUNT = 700n; // Bob deposits post-prove → never absorbed → eligible.
const CAROL_DEPOSIT_AMOUNT = 250n; // Carol's deposit on bridge B, same shape as Bob → eligible.

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);
const CAROL_L1_RECIPIENT = EthAddress.fromString(`0x${'ca401'.padStart(40, '0')}`);

describe('e2e_unprocessed_message_escape_door', () => {
  let rollupSetup: RollupSetup;
  let factory: BridgeFactory;
  let bridgeA: Bridge;
  let bridgeB: Bridge;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;
  let carol: AztecAddress;

  // Deposits captured in beforeAll and consumed by the individual tests below.
  let aliceDepositOnA: DepositResult;
  let bobDepositOnA: DepositResult;
  let carolDepositOnB: DepositResult;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /**
   * Force the L1 inbox to close the subtree containing `depositLeafIndex` by sending no-op L2
   * txs until the inbox's `inProgress` checkpoint is past the deposit's subtree. Each L2 block
   * proposal increments the rollup's checkpoint number, and `Rollup.propose` calls
   * `Inbox.consume(checkpointNumber)` which advances `inProgress` (LAG=1). So the inbox
   * boundary follows the rollup's pending tip — which we drive forward here *without* proving
   * any of those new blocks, leaving the freeze archive pinned to whatever was proven before.
   */
  async function closeInboxCheckpointFor(depositLeafIndex: bigint, bridge: Bridge): Promise<bigint> {
    const depositCheckpoint = depositLeafIndex / SUBTREE_SIZE + 1n;
    await retryUntil(
      async () => {
        const inProgress = await bridge.getInboxInProgress();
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
    // 3 funded accounts: Alice (gets absorbed pre-freeze), Bob (unabsorbed on bridge A), Carol (unabsorbed on bridge B).
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 3 });
    factory = new BridgeFactory(rollupSetup);

    // Bridge A holds Alice + Bob; bridge B is independent and holds Carol. The two bridges share
    // the same TEE signer so the unprocessed-message tests aren't trivially gated by per-bridge
    // TEE registration (same shape as the sibling escape-door tests).
    bridgeA = await factory.deployBridge({ mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT });
    bridgeB = await factory.deployBridge({ mintAmount: CAROL_DEPOSIT_AMOUNT, signer: bridgeA.signer });
    ({ accounts } = rollupSetup.context);
    [alice, bob, carol] = accounts;

    // Step 1: Alice's deposit + claim get baked into the proven L2 archive. Her message leaf
    // index will be *below* the freeze-archive tip's `next_available_leaf_index`, so the
    // unprocessed-message circuit's boundary check fails for her — making her the negative case
    // in the "already-processed deposit can't use this route" assertion below.
    logger.info('Alice deposits to bridge A (will be absorbed into the proven L2 message tree)');
    aliceDepositOnA = await bridgeA.deposit(alice, ALICE_DEPOSIT_AMOUNT);
    await rollupSetup.makeInboxMessageConsumable(aliceDepositOnA.event!.messageKey);
    logger.info('Alice claims her bridge A deposit on L2');
    const aliceClaimReceipt = await bridgeA.claim(
      alice,
      ALICE_DEPOSIT_AMOUNT,
      aliceDepositOnA.sharedSecret,
      aliceDepositOnA.event!.leafIndex,
      aliceDepositOnA.event!.messageKey,
    );

    expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    expect(await bridgeA.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT);

    logger.info("Waiting for Alice's claim block to be proven");
    await rollupSetup.waitForReceiptProven(aliceClaimReceipt);

    // Step 2: Bob's and Carol's deposits land in the inbox AFTER the rollup's proven tip. We do
    // NOT call `makeInboxMessageConsumable` for them — they should not enter the proven L2
    // message tree before freeze.
    logger.info('Bob deposits to bridge A (will be left unprocessed)');
    bobDepositOnA = await bridgeA.deposit(bob, BOB_DEPOSIT_AMOUNT);
    expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

    logger.info('Carol deposits to bridge B (will be left unprocessed)');
    carolDepositOnB = await bridgeB.deposit(carol, CAROL_DEPOSIT_AMOUNT);
    expect(await bridgeB.getBridgeBalance()).toBe(CAROL_DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob cannot withdrawUnprocessedMessage from bridge A before it is frozen',
    async () => {
      // The L1 portal's `NotFrozen` guard fires before any inbox membership / proof verification.
      await expect(
        bridgeA.withdrawUnprocessedMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobDepositOnA.sharedSecret,
          l2Recipient: bob,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow(/NotFrozen|Bridge not frozen/);

      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
    },
    TIMEOUT,
  );

  it(
    'Bob recovers his unprocessed deposit from bridge A via withdrawUnprocessedMessage',
    async () => {
      // Drive the L1 inbox past Bob's deposit's checkpoint by producing more L2 blocks (each
      // proposed checkpoint advances `Inbox.inProgress`). These new blocks are NOT proven, so the
      // freeze archive (captured below) still doesn't include Bob's message in its
      // `l1_to_l2_message_tree`. Without this step the portal's inbox membership check rejects
      // Bob's deposit with `InboxCheckpointStillOpen`.
      const closedCheckpoint = await closeInboxCheckpointFor(bobDepositOnA.event!.leafIndex, bridgeA);
      expect(await bridgeA.getInboxInProgress()).toBeGreaterThan(closedCheckpoint);

      await bridgeA.freeze();

      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

      logger.info('Submitting withdrawUnprocessedMessage for Bob with a real proof + signature');
      await bridgeA.withdrawUnprocessedMessage({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        messageSecret: bobDepositOnA.sharedSecret,
        l2Recipient: bob,
        messageLeafIndex: bobDepositOnA.event!.leafIndex,
      });

      // Bob's L1 recipient received the locked amount; the portal's balance dropped by exactly that.
      expect(await bridgeA.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await bridgeA.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same unprocessed-message escape-door to drain twice',
    async () => {
      // The previous test recorded Bob's siloed claim nullifier in `$isForcedExitNullifierSpent`.
      // A second submission against the same `(messageSecret, l2Recipient, amount,
      // messageLeafIndex)` tuple rebuilds the same `messageHash`, which the TEE silos into the
      // same nullifier, and the portal rejects with `ForcedExitNullifierAlreadySpent`.
      await expect(
        bridgeA.withdrawUnprocessedMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobDepositOnA.sharedSecret,
          l2Recipient: bob,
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
    'Alice cannot use unprocessed-message-escape-door because her deposit was already absorbed into the proven L2 message tree',
    async () => {
      // Alice's deposit message landed in the L2 `l1_to_l2_message_tree` before freeze (she
      // claimed and the block proved). Her `messageLeafIndex` is therefore strictly less than
      // the freeze archive's `next_available_leaf_index`, so the Noir circuit's boundary check
      // (`messageLeafIndex >= next_available_leaf_index`) fails and the TEE signer refuses to
      // sign before any L1 call is made.
      await expect(
        bridgeA.withdrawUnprocessedMessage({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          messageSecret: aliceDepositOnA.sharedSecret,
          l2Recipient: alice,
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
    'Carol recovers her unprocessed deposit from bridge B independently of bridge A',
    async () => {
      // Independent bridge: freeze bridge B (which has only Carol's unprocessed message) and refund.
      // Same flow as Bob on bridge A; confirms the helper isn't accidentally bound to bridge-A-specific state.
      const closedCheckpoint = await closeInboxCheckpointFor(carolDepositOnB.event!.leafIndex, bridgeB);
      expect(await bridgeB.getInboxInProgress()).toBeGreaterThan(closedCheckpoint);

      await bridgeB.freeze();

      expect(await bridgeB.getPublicTokenBalance(CAROL_L1_RECIPIENT)).toBe(0n);
      expect(await bridgeB.getBridgeBalance()).toBe(CAROL_DEPOSIT_AMOUNT);

      await bridgeB.withdrawUnprocessedMessage({
        l1Recipient: CAROL_L1_RECIPIENT,
        amount: CAROL_DEPOSIT_AMOUNT,
        messageSecret: carolDepositOnB.sharedSecret,
        l2Recipient: carol,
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
      // The bond between `(messageSecret, l2Recipient, amount, messageLeafIndex)` and the L1->L2
      // message hash gates this route: tampering with any of them recomputes a different
      // recipient hash + content hash + message hash, which is then NOT a leaf of the L1 inbox
      // subtree at that index. The TEE signer / circuit fail to produce a valid attestation,
      // and even if a forged one made it on-chain the portal's inbox-membership check would
      // reject it. Bridge A is frozen from the earlier test; the only on-chain side effect of a
      // rejection here is gas, so balances stay put.
      const wrongAmount = BOB_DEPOSIT_AMOUNT + 1n;
      await expect(
        bridgeA.withdrawUnprocessedMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: wrongAmount, // mutated
          messageSecret: bobDepositOnA.sharedSecret,
          l2Recipient: bob,
          messageLeafIndex: bobDepositOnA.event!.leafIndex,
        }),
      ).rejects.toThrow();
    },
    TIMEOUT,
  );
});
