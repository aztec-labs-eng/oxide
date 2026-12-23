// `withdraw_constrained` is the withdrawal variant that delivers the change note with constrained delivery. The suite
// checks that the withdrawal finalizes on L1 like a `withdraw`, that the owner finds the change note from onchain data
// alone, and that the owner can spend it.
//
// Run: (cd yarn-project && yarn workspace @oxide/end-to-end run test:e2e e2e_oxide_portal/withdraw_constrained)
import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';

import { jest } from '@jest/globals';

import { getLogger } from '../aztec_e2e/fixtures/setup.js';
import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;

// A distinct L1 recipient so the end-state ERC20 balance checks attribute withdrawals unambiguously.
const L1_RECIPIENT = EthAddress.fromString(`0x${'c0de'.padStart(40, '0')}`);

describe('withdraw_constrained', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
    logger.info('Alice deposits');
    await portal.depositAndStore(alice, DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'finalizes on L1 and leaves a change note that a fresh wallet finds',
    async () => {
      const before = await portal.getPublicTokenBalance(L1_RECIPIENT);

      const initiation = await portal.withdraw(alice, L1_RECIPIENT, 400n, { constrainedDelivery: true });
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await portal.finalizeWithdrawal(initiation, 0);

      expect((await portal.getPublicTokenBalance(L1_RECIPIENT)) - before).toBe(400n);
      expect(await portal.getPrivateBalance(alice)).toBe(600n);

      // A fresh wallet of alice finds her change from onchain data alone: the constrained change note.
      const freshAlice = await portal.restoreInFreshWallet(alice);
      try {
        const token = OxideTokenContract.at(portal.contract.address, freshAlice);
        expect((await token.methods.balance_of(alice).simulate({ from: alice })).result).toBe(600n);
      } finally {
        await freshAlice.stop();
      }
    },
    TIMEOUT,
  );

  it(
    'spends the constrained change note, and a second withdrawal pays the rest',
    async () => {
      const before = await portal.getPublicTokenBalance(L1_RECIPIENT);

      const initiation = await portal.withdraw(alice, L1_RECIPIENT, 600n, { constrainedDelivery: true });
      expect(initiation.tokenOperation.spentNotes.map(spent => spent.note.amount)).toEqual([600n]);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await portal.finalizeWithdrawal(initiation, 0);

      expect((await portal.getPublicTokenBalance(L1_RECIPIENT)) - before).toBe(600n);
      expect(await portal.getPrivateBalance(alice)).toBe(0n);
    },
    TIMEOUT,
  );
});
