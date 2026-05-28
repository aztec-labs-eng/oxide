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

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_unprocessed_message_escape_door', () => {
  let rollupSetup: RollupSetup;
  let factory: BridgeFactory;
  let bridge: Bridge;
  let accounts: AztecAddress[];
  let alice: AztecAddress;
  let bob: AztecAddress;

  let aliceDeposit: DepositResult;
  let bobDeposit: DepositResult;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /**
   * Absorb Inbox subtree containing `depositLeafIndex` by producing unproven L2 blocks until `inProgress` moves past
   * it.
   */
  async function absorbInboxCheckpointFor(depositLeafIndex: bigint, bridge: Bridge): Promise<bigint> {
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
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    factory = new BridgeFactory(rollupSetup);

    bridge = await factory.deployBridge({ mintAmount: ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT });
    ({ accounts } = rollupSetup.context);
    [alice, bob] = accounts;

    logger.info('Alice deposits (will be absorbed into the proven L2 message tree)');
    aliceDeposit = await bridge.deposit(alice, ALICE_DEPOSIT_AMOUNT);
    await rollupSetup.makeInboxMessageConsumable(aliceDeposit.event!.messageKey);
    logger.info('Alice claims her deposit on L2');
    const aliceClaimReceipt = await bridge.claim(
      alice,
      ALICE_DEPOSIT_AMOUNT,
      aliceDeposit.messageSecret,
      aliceDeposit.event!.leafIndex,
      aliceDeposit.event!.messageKey,
    );

    expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    expect(await bridge.getPrivateBalance(alice)).toBe(ALICE_DEPOSIT_AMOUNT);

    logger.info("Waiting for Alice's claim block to be proven");
    await rollupSetup.waitForReceiptProven(aliceClaimReceipt);

    logger.info('Bob deposits (will be left unprocessed)');
    bobDeposit = await bridge.deposit(bob, BOB_DEPOSIT_AMOUNT);
    expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'Bob recovers his unprocessed deposit via withdrawUnprocessedMessage',
    async () => {
      // Absorb the inbox subtree containing Bob's deposit while keeping it out of the proven block
      const absorbedCheckpoint = await absorbInboxCheckpointFor(bobDeposit.event!.leafIndex, bridge);
      expect(await bridge.getInboxInProgress()).toBeGreaterThan(absorbedCheckpoint);

      await bridge.freeze();

      expect(await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(0n);
      expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT + BOB_DEPOSIT_AMOUNT);

      logger.info('Submitting withdrawUnprocessedMessage for Bob with a real proof + signature');
      await bridge.withdrawUnprocessedMessage({
        l1Recipient: BOB_L1_RECIPIENT,
        amount: BOB_DEPOSIT_AMOUNT,
        messageSecret: bobDeposit.messageSecret,
        l2Recipient: bob,
        messageLeafIndex: bobDeposit.event!.leafIndex,
      });

      // Bob's L1 recipient received the locked amount; the portal's balance dropped by exactly that.
      expect(await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Bob cannot replay the same unprocessed-message escape-door to drain twice',
    async () => {
      // A second submission with the same `(messageSecret, l2Recipient, amount, messageLeafIndex)` tuple produces the
      // same siloed nullifier the previous test already spent, so the portal rejects the replay.
      await expect(
        bridge.withdrawUnprocessedMessage({
          l1Recipient: BOB_L1_RECIPIENT,
          amount: BOB_DEPOSIT_AMOUNT,
          messageSecret: bobDeposit.messageSecret,
          l2Recipient: bob,
          messageLeafIndex: bobDeposit.event!.leafIndex,
        }),
      ).rejects.toThrow(/ForcedExitNullifierAlreadySpent/);

      // Bob's L1 balance unchanged; portal escrow unchanged.
      expect(await bridge.getPublicTokenBalance(BOB_L1_RECIPIENT)).toBe(BOB_DEPOSIT_AMOUNT);
      expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    'Alice cannot use unprocessed-message-escape-door with her processed message',
    async () => {
      // Alice's deposit was absorbed into the proven L2 message tree before freeze, so the circuit's boundary check
      // rejects her leaf index and the TEE signer refuses to sign.
      await expect(
        bridge.withdrawUnprocessedMessage({
          l1Recipient: ALICE_L1_RECIPIENT,
          amount: ALICE_DEPOSIT_AMOUNT,
          messageSecret: aliceDeposit.messageSecret,
          l2Recipient: alice,
          messageLeafIndex: aliceDeposit.event!.leafIndex,
        }),
      ).rejects.toThrow();

      // No funds moved — Alice's L1 recipient is still empty.
      expect(await bridge.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(0n);
      expect(await bridge.getBridgeBalance()).toBe(ALICE_DEPOSIT_AMOUNT);
    },
    TIMEOUT,
  );
});
