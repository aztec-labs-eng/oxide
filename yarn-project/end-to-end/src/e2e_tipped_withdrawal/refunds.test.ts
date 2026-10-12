import { EthAddress } from '@aztec/aztec.js/addresses';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';

import { jest } from '@jest/globals';

import { FrozenPortalFixture } from '../test_utils/portal/frozen_portal.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 600_000;

const DEPOSIT_AMOUNT = 1_000n;
const PROCESSOR_TIP = 30n;

/** One tipped refund of one frozen-portal item, paid to its own L1 recipient. */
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
    refund: async (fixture, l1Recipient) =>
      await fixture.portal.refundFrozenNotes({
        owner: fixture.noteOwner,
        l1Recipient,
        notesToRefund: await fixture.portal.refundableFrozenNotes(fixture.noteOwner),
        processorTip: PROCESSOR_TIP,
      }),
  },
  {
    kind: 'frozen-deposit',
    l1Recipient: EthAddress.fromString(`0x${'b0b2'.padStart(40, '0')}`),
    amount: fixture => fixture.frozenDeposit.amount,
    refund: async (fixture, l1Recipient) => {
      const { amount, sharedSecretSalt, recipient, messageKey, messageLeafIndex } = fixture.frozenDeposit;
      await fixture.portal.refundFrozenDeposit({
        l1Recipient,
        amount,
        processorTip: PROCESSOR_TIP,
        sharedSecretSalt,
        l2Recipient: recipient,
        messageKey,
        messageLeafIndex,
      });
    },
  },
  {
    kind: 'unprocessed-deposit',
    l1Recipient: EthAddress.fromString(`0x${'b0b3'.padStart(40, '0')}`),
    amount: fixture => fixture.unprocessedDeposit.amount,
    refund: async (fixture, l1Recipient) => {
      const { amount, sharedSecretSalt, recipient, messageLeafIndex, l1BlockNumber } = fixture.unprocessedDeposit;
      await fixture.portal.refundUnprocessedDeposit({
        l1Recipient,
        amount,
        processorTip: PROCESSOR_TIP,
        sharedSecretSalt,
        l2Recipient: recipient,
        messageLeafIndex,
        l1BlockNumber,
      });
    },
  },
];

// Each refund kind with a processor tip, on one frozen portal that holds one item of each kind.
describe('tipped refunds', () => {
  let rollupSetup: RollupSetup;
  let fixture: FrozenPortalFixture;
  let processorAddress: EthAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 4 });
    fixture = await FrozenPortalFixture.create(rollupSetup, {
      amounts: { frozenNote: DEPOSIT_AMOUNT, frozenDeposit: DEPOSIT_AMOUNT, unprocessedDeposit: DEPOSIT_AMOUNT },
    });
    // The L1 account that submits the refund receives the processor tip.
    processorAddress = fixture.portal.l1Account();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it.each(ROWS)(
    '$kind refund with processor tip: recipient nets amount minus tip, processor receives the tip',
    async ({ kind, l1Recipient, amount, refund }) => {
      const { portal } = fixture;
      const recipientBalanceBefore = await portal.getPublicTokenBalance(l1Recipient);
      const processorBalanceBefore = await portal.getPublicTokenBalance(processorAddress);
      const portalBalanceBefore = await portal.getPortalBalance();

      logger.info(`Refunding the ${kind} item via the Portal with processorTip=${PROCESSOR_TIP}`);
      await refund(fixture, l1Recipient);

      expect((await portal.getPublicTokenBalance(l1Recipient)) - recipientBalanceBefore).toBe(
        amount(fixture) - PROCESSOR_TIP,
      );
      expect((await portal.getPublicTokenBalance(processorAddress)) - processorBalanceBefore).toBe(PROCESSOR_TIP);
      expect(portalBalanceBefore - (await portal.getPortalBalance())).toBe(amount(fixture));
    },
    TIMEOUT,
  );
});
