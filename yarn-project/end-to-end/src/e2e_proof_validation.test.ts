// Proof-validation e2e: generates a *real* Noir proof for each of the three refund circuits
// (frozen-notes, frozen-deposit, unprocessed-deposit) against a frozen archive, then calls the
// corresponding deployed L1 `HonkVerifier.verify(bytes proof, bytes32[] publicInputs)` *directly*
// — bypassing the OxidePortal — and asserts it returns true.
//
// Run with `OXIDE_GENERATE_TEST_DATA=1` to additionally export each proof + public inputs to
// `l1-contracts/test/fixtures/<circuit>_proof.json` for Solidity tests to consume:
//   OXIDE_GENERATE_TEST_DATA=1 yarn workspace @oxide/end-to-end test:e2e e2e_proof_validation
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { retryUntil } from '@aztec/foundation/retry';
import type { CompleteAddress } from '@aztec/stdlib/contract';
import { TxHash } from '@aztec/stdlib/tx';

import {
  FrozenDepositRefundVerifierAbi,
  FrozenNotesRefundVerifierAbi,
  UnprocessedDepositRefundVerifierAbi,
} from '@oxide/l1-contracts';
import { buildFrozenDepositRefundProof } from '@oxide/oxide-client/frozen_deposit.js';
import { buildFrozenNotesRefundProof, getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import type { DepositResult } from '@oxide/oxide-client/l1_operations.js';
import { buildSpendMetadata } from '@oxide/oxide-client/spend_metadata.js';
import { buildUnprocessedDepositRefundProof } from '@oxide/oxide-client/unprocessed_deposit.js';

import { jest } from '@jest/globals';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Abi, type Hex, getContract } from 'viem';

import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;

// Inbox subtree width; a deposit's message lands in checkpoint `leafIndex / SUBTREE_SIZE + 1`.
const SUBTREE_SIZE = 1024n;

const NOTES_AMOUNT = 1000n;
const DEPOSIT_AMOUNT = 700n;
const UNPROCESSED_AMOUNT = 500n;

const ALICE_L1_RECIPIENT = EthAddress.fromString(`0x${'a11ce'.padStart(40, '0')}`);
const BOB_L1_RECIPIENT = EthAddress.fromString(`0x${'b0b'.padStart(40, '0')}`);

describe('e2e_proof_validation', () => {
  let rollupSetup: RollupSetup;
  let factory: PortalFactory;
  let aztecNode: AztecNode;
  let alice: AztecAddress;
  let bob: AztecAddress;

  // One portal per circuit — each freezes independently against the same rollup, capturing whatever
  // is proven at its own freeze time (which differs by circuit; see beforeAll).
  let notesPortal: Portal;
  let depositPortal: Portal;
  let unprocessedPortal: Portal;

  // Deposit handles + secrets captured in beforeAll and consumed by the per-circuit tests.
  let depositRefundHandle: DepositResult;
  let depositSecret: Fr;
  let unprocessedHandle: DepositResult;
  let unprocessedSecret: Fr;

  const logger = getLogger();

  jest.setTimeout(TIMEOUT);

  /** Repo root, located by walking up from cwd until the Foundry `l1-contracts` project is found.
   *  Keyed on `l1-contracts/foundry.toml` specifically — `yarn-project/l1-contracts` is a separate
   *  TS ABI-wrapper package (no foundry.toml), so a bare `l1-contracts` check would stop there. */
  function findRepoRoot(): string {
    let dir = process.cwd();
    while (!existsSync(join(dir, 'l1-contracts', 'foundry.toml'))) {
      const parent = dirname(dir);
      if (parent === dir) {
        throw new Error(
          `Could not locate repo root (no l1-contracts/foundry.toml found walking up from ${process.cwd()})`,
        );
      }
      dir = parent;
    }
    return dir;
  }

  /** Barretenberg emits public inputs as hex field elements; normalise each to a `0x`-prefixed
   *  32-byte string so it round-trips through both viem's `bytes32[]` arg and `vm.parseJsonBytes32Array`. */
  function normalizePublicInputs(publicInputs: Fr[]): Hex[] {
    return publicInputs.map(pi => pi.toString() as Hex);
  }

  /** Call a deployed refund `HonkVerifier.verify(proof, publicInputs)` directly (not via the portal). */
  async function verifyDirectly(
    verifierAddress: EthAddress,
    abi: Abi,
    proof: Buffer,
    publicInputs: Fr[],
  ): Promise<boolean> {
    const { l1Client } = rollupSetup.context.deployL1ContractsValues;
    const verifier = getContract({ address: verifierAddress.toString() as Hex, abi, client: l1Client });
    return (await verifier.read.verify([
      `0x${proof.toString('hex')}` as Hex,
      normalizePublicInputs(publicInputs),
    ])) as boolean;
  }

  /** When `OXIDE_GENERATE_TEST_DATA=1`, write `{ proof, publicInputs }` to
   *  `l1-contracts/test/fixtures/<circuit>_proof.json`. Proof is a `0x`-hex byte string, public
   *  inputs a `0x`-hex bytes32 array — both readable from Solidity via `vm.readFile` + stdJson. */
  function maybeExportFixture(circuit: string, proof: Buffer, publicInputs: Fr[]): void {
    if (process.env['OXIDE_GENERATE_TEST_DATA'] !== '1') {
      return;
    }
    const dir = join(findRepoRoot(), 'l1-contracts', 'test', 'fixtures');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${circuit}_proof.json`);
    const fixture = { proof: `0x${proof.toString('hex')}`, publicInputs: normalizePublicInputs(publicInputs) };
    writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
    logger.info(`Wrote proof fixture ${file}`);
  }

  /** Resolve an L2 recipient's address preimage + master tagging secret key from the funded accounts,
   *  for the second-factor Schnorr signature the deposit-refund circuits verify under `tpk_m`. */
  async function recipientPreimageAndTsk(
    l2Recipient: AztecAddress,
  ): Promise<{ addressPreimage: CompleteAddress; masterTaggingSecretKey: GrumpkinScalar }> {
    const entry = rollupSetup.fundedAccounts.find(a => a.address.equals(l2Recipient));
    if (!entry) {
      throw new Error(`No fundedAccounts entry for ${l2Recipient}`);
    }
    const meta = await buildSpendMetadata({
      secret: entry.secret,
      salt: entry.salt,
      signingKey: entry.signingKey,
      creationTxHash: TxHash.zero(),
      // The funded accounts are v5 genesis `schnorr_initializerless` accounts; deriving their
      // preimage through the constructor-based Schnorr class yields a different address and the
      // TEE rejects the spend.
      initializerless: entry.type === 'schnorr_initializerless',
    });
    return { addressPreimage: meta.ownerAddressPreimage, masterTaggingSecretKey: meta.masterTaggingSecretKey };
  }

  /** Produce unproven L2 blocks until the inbox subtree holding `depositLeafIndex` closes — so the
   *  message is absorbed into the inbox but stays out of the proven message tree (the unprocessed case). */
  async function absorbInboxCheckpointFor(depositLeafIndex: bigint, portal: Portal): Promise<void> {
    const depositCheckpoint = depositLeafIndex / SUBTREE_SIZE + 1n;
    await retryUntil(
      async () => {
        if ((await portal.getInboxInProgress()) > depositCheckpoint) {
          return true;
        }
        await rollupSetup.advanceL2Block();
        return false;
      },
      `inbox checkpoint ${depositCheckpoint} to close`,
      120,
      1,
    );
  }

  beforeAll(async () => {
    rollupSetup = await RollupSetup.create({ numberOfAccounts: 2 });
    factory = new PortalFactory(rollupSetup);
    ({ aztecNode } = rollupSetup.context);
    [alice, bob] = rollupSetup.context.accounts;

    notesPortal = await factory.deployPortal({ mintAmount: NOTES_AMOUNT });
    depositPortal = await factory.deployPortal({ mintAmount: DEPOSIT_AMOUNT });
    unprocessedPortal = await factory.deployPortal({ mintAmount: UNPROCESSED_AMOUNT });

    // frozen-notes: give Alice a spendable note. Deposit to Bob, materialize it, then transfer to Alice.
    const notesSecret = Fr.random();
    const notesDeposit = await notesPortal.deposit(bob, NOTES_AMOUNT, notesSecret);
    // frozen-deposit: an unclaimed deposit for Bob whose message we push into the proven tree below.
    depositSecret = Fr.random();
    depositRefundHandle = await depositPortal.deposit(bob, DEPOSIT_AMOUNT, depositSecret);

    await rollupSetup.makeInboxMessageConsumable(notesDeposit.event!.messageKey, depositRefundHandle.event!.messageKey);

    logger.info('Materializing + transferring the frozen-notes note to Alice');
    await notesPortal.storeUnclaimedDeposit(bob, NOTES_AMOUNT, notesSecret, notesDeposit.event!.leafIndex);
    const lastSetupReceipt = await notesPortal.transfer(bob, alice, NOTES_AMOUNT);
    // depositPortal's deposit is deliberately left unclaimed (no store/transfer): eligible for refund.

    // Prove everything so both frozen portals capture an archive that includes the notes transfer and
    // both deposit messages (Bob's deposit message must be in the proven message tree; his claim
    // nullifier must be absent).
    logger.info('Waiting for setup txs to be proven');
    await rollupSetup.waitForReceiptProven(lastSetupReceipt);

    logger.info('Freezing the frozen-notes and frozen-deposit portals');
    await notesPortal.freeze();
    await depositPortal.freeze();

    // unprocessed-deposit: deposit AFTER proving, absorb into the inbox subtree, but never prove it —
    // so the message is out of the proven message tree at freeze time (the unprocessed escape).
    logger.info('Depositing (post-prove) for the unprocessed-deposit case, then freezing');
    unprocessedSecret = Fr.random();
    unprocessedHandle = await unprocessedPortal.deposit(bob, UNPROCESSED_AMOUNT, unprocessedSecret);
    await absorbInboxCheckpointFor(unprocessedHandle.event!.leafIndex, unprocessedPortal);
    await unprocessedPortal.freeze();
  }, TIMEOUT);

  afterAll(() => rollupSetup.teardown());

  it(
    'FrozenNotesRefundVerifier accepts a real proof',
    async () => {
      const archive = await notesPortal.getFrozenArchive();
      const notes = await getRefundableFrozenNotes(
        notesPortal.portal,
        notesPortal.contract,
        alice,
        notesPortal.resolveSpendMetadata,
      );
      expect(notes.length).toBeGreaterThan(0);

      const { proof, publicInputs } = await buildFrozenNotesRefundProof(notesPortal.portal, {
        node: aztecNode,
        signer: notesPortal.signer,
        l2Token: notesPortal.contract.address,
        archive,
        l1Recipient: ALICE_L1_RECIPIENT,
        processorTip: 0n,
        notes,
        resolveSpendMetadata: notesPortal.resolveSpendMetadata,
      });

      const verified = await verifyDirectly(
        notesPortal.frozenNotesRefundVerifierAddress,
        FrozenNotesRefundVerifierAbi as Abi,
        proof,
        publicInputs,
      );
      expect(verified).toBe(true);

      maybeExportFixture('frozen_notes_refund', proof, publicInputs);
    },
    TIMEOUT,
  );

  it(
    'FrozenDepositRefundVerifier accepts a real proof',
    async () => {
      const archive = await depositPortal.getFrozenArchive();
      const { addressPreimage, masterTaggingSecretKey } = await recipientPreimageAndTsk(bob);

      const { proof, publicInputs } = await buildFrozenDepositRefundProof(depositPortal.portal, {
        node: aztecNode,
        signer: depositPortal.signer,
        l2Token: depositPortal.contract.address,
        archive,
        l1Recipient: BOB_L1_RECIPIENT,
        amount: DEPOSIT_AMOUNT,
        processorTip: 0n,
        messageSecret: depositSecret,
        l2Recipient: bob,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
        messageKey: depositRefundHandle.event!.messageKey,
        messageLeafIndex: depositRefundHandle.event!.leafIndex,
      });

      const verified = await verifyDirectly(
        depositPortal.frozenDepositRefundVerifierAddress,
        FrozenDepositRefundVerifierAbi as Abi,
        proof,
        publicInputs,
      );
      expect(verified).toBe(true);

      maybeExportFixture('frozen_deposit_refund', proof, publicInputs);
    },
    TIMEOUT,
  );

  it(
    'UnprocessedDepositRefundVerifier accepts a real proof',
    async () => {
      const frozenArchive = await unprocessedPortal.getFrozenArchive();
      const { addressPreimage, masterTaggingSecretKey } = await recipientPreimageAndTsk(bob);

      const { proof, publicInputs } = await buildUnprocessedDepositRefundProof(unprocessedPortal.portal, {
        node: aztecNode,
        signer: unprocessedPortal.signer,
        l2Token: unprocessedPortal.contract.address,
        frozenArchive,
        l1Recipient: BOB_L1_RECIPIENT,
        amount: UNPROCESSED_AMOUNT,
        processorTip: 0n,
        messageSecret: unprocessedSecret,
        l2Recipient: bob,
        l2RecipientAddressPreimage: addressPreimage,
        l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
        messageLeafIndex: unprocessedHandle.event!.leafIndex,
      });

      const verified = await verifyDirectly(
        unprocessedPortal.unprocessedDepositRefundVerifierAddress,
        UnprocessedDepositRefundVerifierAbi as Abi,
        proof,
        publicInputs,
      );
      expect(verified).toBe(true);

      maybeExportFixture('unprocessed_deposit_refund', proof, publicInputs);
    },
    TIMEOUT,
  );
});
