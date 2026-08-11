import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import { getTransferMetaLen } from '@oxide/oxide-client/l2_operations.js';
import { getIncomingTransfers } from '@oxide/oxide-client/transfer_events.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;
const TRANSFER_AMOUNT = 400n;
const META_TRANSFER_AMOUNT = 300n;
const PLAIN_TRANSFER_AMOUNT = TRANSFER_AMOUNT - META_TRANSFER_AMOUNT;
const WITHDRAW_AMOUNT = DEPOSIT_AMOUNT - TRANSFER_AMOUNT;

// The token treats meta as an opaque app-defined blob; distinct nonzero fields prove verbatim pass-through.
const TRANSFER_META_LEN = getTransferMetaLen(OxideTokenContract.artifact);
const META = Array.from({ length: TRANSFER_META_LEN }, (_, i) => new Fr(i + 1));

// A distinct L1 recipient so the end-state ERC20 balance check attributes the withdrawal unambiguously.
const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);

// Bob submits txs that spend Alice's balance. `l2Ops.submit` creates and attaches Alice's authwits
// transparently because the shared test wallet manages both accounts; the negative cases (missing /
// self-nonzero-nonce authwit) live in the Noir TXE tests.
describe('delegated (authwit) operations', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });

    const messageSecret = Fr.random();
    const { event } = await portal.deposit(alice, DEPOSIT_AMOUNT, messageSecret);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeDeposit(alice, DEPOSIT_AMOUNT, messageSecret, event!.leafIndex);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    "Bob transfers Alice's funds to himself with her authwit",
    async () => {
      // Two ops in one tx: one carries meta (covered by Alice's authwit), one doesn't.
      const result = await portal
        .transferOps(alice, bob, META_TRANSFER_AMOUNT, META)
        .transferOps(alice, bob, PLAIN_TRANSFER_AMOUNT)
        .submit(bob);

      expect(result.tokenOperation.deposits).toHaveLength(1);
      // Bob's two notes plus Alice's change note.
      expect(result.tokenOperation.createdNotes).toHaveLength(3);

      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT - TRANSFER_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT);

      const incoming = await getIncomingTransfers(rollupSetup.context.wallet, portal.contract.address, [bob]);
      expect(incoming).toHaveLength(2);
      for (const transfer of incoming) {
        expect(transfer.from.equals(alice)).toBe(true);
        expect(transfer.to.equals(bob)).toBe(true);
      }
      const withMeta = incoming.find(t => t.amount === META_TRANSFER_AMOUNT)!;
      expect(withMeta.meta.map(f => f.toBigInt())).toEqual(META.map(f => f.toBigInt()));
      const withoutMeta = incoming.find(t => t.amount === PLAIN_TRANSFER_AMOUNT)!;
      expect(withoutMeta.meta.every(f => f.isZero())).toBe(true);
      expect(withoutMeta.meta).toHaveLength(TRANSFER_META_LEN);
    },
    TIMEOUT,
  );

  it(
    "Bob initiates Alice's withdrawal with her authwit and finalizes it on L1",
    async () => {
      const initiation = await portal.withdrawOps(alice, ALICE_L1_RECIPIENT, WITHDRAW_AMOUNT).submit(bob);
      // The outbox witness lookup inside `completeWithdraw` spins until the burn block is proven.
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await portal.completeWithdraw(initiation, 0 /* withdrawal_index */);

      expect(await portal.getPrivateBalance(alice)).toBe(0n);
      expect(await portal.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(WITHDRAW_AMOUNT);
    },
    TIMEOUT,
  );
});
