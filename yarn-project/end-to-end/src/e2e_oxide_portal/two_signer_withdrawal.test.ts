import { type AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

const TIMEOUT = 1_200_000;

// A distinct L1 recipient so the end-state ERC20 balance check attributes the withdraw unambiguously
// (Anvil's default account funded the deposit).
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

// The withdrawal is burned on L2 under the portal's original enclave signer, then finalized on L1 by a
// second, independently-keyed enclave registered as an interchangeable peer. This exercises the
// cross-signer failover the published-withdrawal path supports: the enclave keys both the burn-signature
// check and the signer-approval witness off the signer named in the burn effects, not the finalizer, so
// any approved peer can finalize another enclave's withdrawal.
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
    'a second enclave finalizes a withdrawal the first one burned',
    async () => {
      // Register a peer enclave against the same cert chain + PCR0. Its secp256k1 key is independent of
      // the portal's original signer, so finalizing with it genuinely crosses signers rather than
      // re-using the burning key.
      const peer = await portal.registerPeerSigner();
      expect(peer.publicKey.x.equals(portal.signer.publicKey.x)).toBe(false);

      // Fund Bob and burn the withdrawal. The burn is signed on L2 by the portal's original signer, so
      // the burn effects name that signer, not the peer.
      const sharedSecretSalt = Fr.random();
      const { event } = await portal.deposit(bob, DEPOSIT_AMOUNT, sharedSecretSalt);
      const { leafIndex: messageLeafIndex, messageKey } = event!;
      await rollupSetup.makeInboxMessageConsumable(messageKey);
      await portal.storeUnclaimedDeposit(bob, DEPOSIT_AMOUNT, sharedSecretSalt, messageLeafIndex);

      const bobBalanceBefore = await portal.getPublicTokenBalance(BOB_L1_RECIPIENT);

      const initiation = await portal.withdraw(bob, BOB_L1_RECIPIENT, DEPOSIT_AMOUNT);
      // The outbox witness lookup inside the finalize path spins until the burn block is proven.
      await rollupSetup.waitForReceiptProven(initiation.receipt);

      // Finalize with the peer, not the burning signer. The peer's enclave validates the burn against the
      // original signer named in the effects, and L1 accepts the peer's own finalization signature.
      await portal.completeWithdrawPublished(initiation.receipt.txHash, 0 /* withdrawal_index */, peer);

      expect((await portal.getPublicTokenBalance(BOB_L1_RECIPIENT)) - bobBalanceBefore).toBe(DEPOSIT_AMOUNT);
      expect(await portal.getPortalBalance()).toBe(0n);
    },
    TIMEOUT,
  );
});
