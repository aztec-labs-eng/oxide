import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal.js';
import { PortalFactory } from '../test_utils/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup_setup.js';

// The rollup boot + per-portal deploys exceed the default budget on 2-core CI runners.
const TIMEOUT = 1_200_000;

describe('Lazy claiming behavior', () => {
  let rollupSetup: RollupSetup;
  let portal: Portal;
  let alice: AztecAddress;
  let bob: AztecAddress;

  jest.setTimeout(TIMEOUT);

  const FIRST_DEPOSIT = 300n;
  const SECOND_DEPOSIT = 200n;
  const FIRST_TRANSFER = 120n;

  // Captured by the first test so the store-after-consume test can replay the exact same deposit.
  let firstDepositSharedSecretSalt: Fr;
  let firstDepositLeafIndex: bigint;

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create();
    [alice, bob] = rollupSetup.context.accounts;
    portal = await new PortalFactory(rollupSetup).deployPortal({ mintAmount: FIRST_DEPOSIT + SECOND_DEPOSIT });
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it('stores an unclaimed deposit', async () => {
    const sharedSecretSalt = Fr.random();
    const { event } = await portal.deposit(alice, FIRST_DEPOSIT, sharedSecretSalt);
    await rollupSetup.makeInboxMessageConsumable(event!.messageKey);
    await portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, sharedSecretSalt, event!.leafIndex);

    firstDepositSharedSecretSalt = sharedSecretSalt;
    firstDepositLeafIndex = event!.leafIndex;

    expect(await portal.getPrivateBalance(alice)).toBe(FIRST_DEPOSIT);
  });

  it('rejects storing the same deposit twice', async () => {
    await expect(
      portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, firstDepositSharedSecretSalt, firstDepositLeafIndex),
    ).rejects.toThrow(/deposit already stored/);
  });

  it('a spend claims the stored deposit', async () => {
    const result = await portal.transferOps(alice, bob, FIRST_TRANSFER).submit(alice);

    expect(result.tokenOperation.deposits).toHaveLength(1);
    // The consumed deposit no longer counts toward the balance: what remains is the change note.
    expect(await portal.getPrivateBalance(alice)).toBe(FIRST_DEPOSIT - FIRST_TRANSFER);
    expect(await portal.getPrivateBalance(bob)).toBe(FIRST_TRANSFER);
  });

  it('rejects storing an already-consumed deposit', async () => {
    // Consumption only emits the nullifier — the message itself stays in the L1 -> L2 message tree — so this
    // fails on the nullifier check rather than on membership.
    await expect(
      portal.storeUnclaimedDeposit(alice, FIRST_DEPOSIT, firstDepositSharedSecretSalt, firstDepositLeafIndex),
    ).rejects.toThrow(/deposit already spent/);
  });
});
