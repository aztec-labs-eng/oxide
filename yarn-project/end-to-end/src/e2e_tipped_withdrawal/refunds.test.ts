import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { FrozenPortalFixture } from '../test_utils/portal/frozen_portal.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;

/** One refund of one frozen-portal item, paid to its own L1 recipient. */
interface RefundRow {
  kind: string;
  l1Recipient: EthAddress;
  amount: (fixture: FrozenPortalFixture) => bigint;
  refund: (fixture: FrozenPortalFixture, l1Recipient: EthAddress) => Promise<void>;
}

const ROWS: RefundRow[] = [
  {
    kind: 'frozen-notes',
    l1Recipient: EthAddress.fromString(`0x${'b0b1'.padStart(40, '0')}`),
    amount: fixture => fixture.frozenNoteAmount,
    refund: async (fixture, l1Recipient) => {
      await fixture.portal.refundFrozenNotes({
        owner: fixture.noteOwner,
        l1Recipient,
        notesToRefund: await fixture.portal.refundableFrozenNotes(fixture.noteOwner),
      });
    },
  },
  {
    kind: 'frozen-deposit',
    l1Recipient: EthAddress.fromString(`0x${'b0b2'.padStart(40, '0')}`),
    amount: fixture => fixture.frozenDeposit.amount,
    refund: async (fixture, l1Recipient) => {
      await fixture.portal.refundFrozenDeposits({
        l1Recipient,
        l2Recipient: fixture.frozenDeposit.recipient,
        deposits: [fixture.frozenDeposit],
      });
    },
  },
  {
    kind: 'unprocessed-deposit',
    l1Recipient: EthAddress.fromString(`0x${'b0b3'.padStart(40, '0')}`),
    amount: fixture => fixture.unprocessedDeposit.amount,
    refund: async (fixture, l1Recipient) => {
      const { amount, sharedSecretSalt, recipient, messageLeafIndex } = fixture.unprocessedDeposit;
      await fixture.portal.refundUnprocessedDeposit({
        l1Recipient,
        amount,
        sharedSecretSalt,
        l2Recipient: recipient,
        messageLeafIndex,
      });
    },
  },
];

// Each refund kind, on one frozen portal that holds one item of each kind.
describe('refunds', () => {
  let rollupSetup: RollupSetup;
  let fixture: FrozenPortalFixture;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ accounts: { amount: 4 } });
    fixture = await FrozenPortalFixture.create(rollupSetup, {
      amounts: { frozenNote: DEPOSIT_AMOUNT, frozenDeposit: DEPOSIT_AMOUNT, unprocessedDeposit: DEPOSIT_AMOUNT },
    });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it.each(ROWS)(
    '$kind refund: the recipient receives the amount',
    async ({ kind, l1Recipient, amount, refund }) => {
      const { portal } = fixture;
      const recipientBalanceBefore = await portal.getPublicTokenBalance(l1Recipient);
      const portalBalanceBefore = await portal.getPortalBalance();

      logger.info(`Refunding the ${kind} item via the Portal`);
      await refund(fixture, l1Recipient);

      expect((await portal.getPublicTokenBalance(l1Recipient)) - recipientBalanceBefore).toBe(amount(fixture));
      expect(portalBalanceBefore - (await portal.getPortalBalance())).toBe(amount(fixture));
    },
    TIMEOUT,
  );
});
