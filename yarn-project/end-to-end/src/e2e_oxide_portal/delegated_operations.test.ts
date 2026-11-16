import { type AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import type { AuthWitness } from '@aztec-labs/aztec.js/authorization';

import { buildStablecoinWithdrawal } from '@oxide/oxide-client/executors/stablecoin_withdrawal_executor.js';

import { jest } from '@jest/globals';

import { Portal } from '../test_utils/portal/portal.js';
import { PortalFactory } from '../test_utils/portal/portal_factory.js';
import { RollupSetup } from '../test_utils/rollup/rollup_setup.js';

const TIMEOUT = 1_200_000;

const DEPOSIT_AMOUNT = 1_000n;
const TRANSFER_AMOUNT = 400n;
const WITHDRAW_AMOUNT = DEPOSIT_AMOUNT - TRANSFER_AMOUNT;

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

    await portal.depositAndStore(alice, DEPOSIT_AMOUNT);
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  afterEach(() => jest.restoreAllMocks());

  it(
    "Bob transfers Alice's funds to himself with her authwit",
    async () => {
      const result = await portal.transferOps(alice, bob, TRANSFER_AMOUNT).submit(bob);

      expect(result.tokenOperation.deposits).toHaveLength(1);
      // Bob's note plus Alice's change note.
      expect(result.tokenOperation.createdNotes).toHaveLength(2);

      expect(await portal.getPrivateBalance(alice)).toBe(DEPOSIT_AMOUNT - TRANSFER_AMOUNT);
      expect(await portal.getPrivateBalance(bob)).toBe(TRANSFER_AMOUNT);
    },
    TIMEOUT,
  );

  it(
    "Bob initiates Alice's stablecoin withdrawal with one authwit from her, and Alice recovers it in a fresh wallet and finalizes it",
    async () => {
      const { wallet } = rollupSetup.context;
      const createAuthWit = jest.spyOn(wallet, 'createAuthWit');
      const simulateTx = jest.spyOn(wallet, 'simulateTx');
      const sendTx = jest.spyOn(wallet, 'sendTx');

      const initiation = await portal
        .prebuiltOps(
          buildStablecoinWithdrawal({
            from: alice,
            executor: portal.stablecoinWithdrawalExecutor,
            recipient: ALICE_L1_RECIPIENT,
            relayerTip: 0n,
            amount: WITHDRAW_AMOUNT,
            proverTip: 0n,
            recoveryAccount: portal.l1Account(),
          }).operation,
        )
        .submit(bob);

      // Alice signs one authwit, and both the simulation and the real tx carry it.
      expect(createAuthWit).toHaveBeenCalledTimes(1);
      const authWitness = await (createAuthWit.mock.results[0].value as Promise<AuthWitness>);
      for (const [payload] of [simulateTx.mock.calls[0], sendTx.mock.calls[0]]) {
        expect(payload.authWitnesses.some(witness => witness.requestHash.equals(authWitness.requestHash))).toBe(true);
      }

      // The outbox witness lookup spins until the initiation block is proven.
      await rollupSetup.waitForReceiptProven(initiation.receipt);
      // Alice's recovery events are tagged by Alice, so a fresh wallet with her keys finds them without knowing Bob.
      await portal.finalizeRecoveredWithdrawal(alice, initiation.receipt.txHash);

      expect(await portal.getPrivateBalance(alice)).toBe(0n);
      expect(await portal.getPublicTokenBalance(ALICE_L1_RECIPIENT)).toBe(WITHDRAW_AMOUNT);
    },
    TIMEOUT,
  );
});
