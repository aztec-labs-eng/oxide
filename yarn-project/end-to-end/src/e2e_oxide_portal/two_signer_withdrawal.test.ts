import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// The withdrawal is initiated on L2 under the portal's original enclave signer, then finalized on L1 by a
// second, independently-keyed enclave registered as an interchangeable peer.
describe('published withdrawal finalized by a peer signer', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let bob: AztecAddress;

  jest.setTimeout(TIMEOUT);

  const DEPOSIT_AMOUNT = 1_000n;

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: DEPOSIT_AMOUNT });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'a second enclave finalizes a withdrawal the first one signed',
    async () => {
      const peer = await portal.registerPeerSigner();
      expect(peer.publicKey.x.equals(portal.signer.publicKey.x)).toBe(false);

      await portal.depositAndStore(bob, DEPOSIT_AMOUNT);
      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      await portal.completeRecoveredWithdraw(bob, initiation.receipt.txHash, 0 /* withdrawal_index */, {
        signer: peer,
      });

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
