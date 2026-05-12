import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { BatchCall, type Contract, toSimulateOptions } from '@aztec/aztec.js/contracts';
import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { Capsule, type TxReceipt } from '@aztec/stdlib/tx';

import { getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';
import type { SignTokenOperationOutput, TeeSigner, TokenOperation } from '@oxide/tee/types.js';
import { TEEMetadata } from '@oxide/tee/types.js';

import {
  NOTE_SIGNATURE_CAPSULE_SLOT,
  WITHDRAWAL_SIGNATURE_CAPSULE_SLOT,
  buildSeedCapsule,
  buildStrictModeCapsule,
  buildTeeExitMessageHashesCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
} from './capsules.js';
import {
  type NullificationEffectData,
  type SpendMetadata,
  buildTokenOperation,
  collectTokenEffects,
} from './token_operations_collector.js';

/**
 * Wallet-and-contract context shared across the three token operations.
 */
export interface OperationContext {
  wallet: Wallet;
  node: AztecNode;
  signer: TeeSigner;
  contract: Contract;
  paymentMethod?: SponsoredFeePaymentMethod;
}

export interface WithdrawResult {
  receipt: TxReceipt;
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

/**
 * L1->L2 deposit claim: consumes an L1 deposit message on L2 and mints a private note for
 * `recipient`. Sender is the `recipient` (claim is unauthenticated). Caller must have
 * waited for the L1->L2 message to be consumable before invoking.
 */
export async function deposit(
  ctx: OperationContext,
  recipient: AztecAddress,
  amount: bigint,
  sharedSecret: Fr,
  messageLeafIndex: bigint,
  messageKey: Fr,
): Promise<{ receipt: TxReceipt }> {
  const { wallet, node, signer, contract, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  const seedCapsule = buildSeedCapsule(contract.address);
  const resetCall = contract.methods.reset_note_index();
  const claimSimCall = contract.methods
    .claim(recipient, amount, sharedSecret, new Fr(messageLeafIndex))
    .with({ capsules: [seedCapsule] });

  const simPayload = await new BatchCall(wallet, [resetCall, claimSimCall]).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from: recipient, fee }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const collected = collectTokenEffects(contract.address, simResult.offchainEffects);

  const anchorBlockHash = await anchorBlockHeader.hash();
  const witness = await node.getL1ToL2MessageMembershipWitness(anchorBlockHash, messageKey);
  if (!witness) {
    throw new Error(`No L1->L2 membership witness for deposit message ${messageKey}`);
  }
  const [witnessLeafIndex, siblingPath] = witness;
  if (witnessLeafIndex !== messageLeafIndex) {
    throw new Error(
      `Deposit witness leaf index ${witnessLeafIndex} does not match event leaf index ${messageLeafIndex}`,
    );
  }

  const tokenOperation = await buildTokenOperation(node, contract.address, anchorBlockHeader, collected, [], {
    deposits: [{ recipient, amount, sharedSecret, messageLeafIndex, siblingPath: siblingPath.toTuple() }],
    exits: [],
  });

  const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } =
    await signer.signTokenOperation(tokenOperation);

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[i];
      return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );

  const claimCall = contract.methods
    .claim(recipient, amount, sharedSecret, new Fr(messageLeafIndex))
    .with({ capsules: [seedCapsule, buildStrictModeCapsule(contract.address), ...signatureCapsules] });
  const publishDaCall = contract.methods.publish_da().with({
    capsules: [
      buildTeeNotesCapsule(contract.address, teeNotes),
      buildTeeRequiredNullifiersCapsule(contract.address, requiredNullifiers),
      buildTeeMetadataCapsule(
        contract.address,
        new TEEMetadata(signer.publicKey.x, signer.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
      ),
      buildTeeExitMessageHashesCapsule(contract.address, exitMessageHashes),
    ],
  });

  const { receipt } = await new BatchCall(wallet, [resetCall, claimCall, publishDaCall]).send({
    from: recipient,
    fee,
  });
  return { receipt };
}

/** Private L2->L2 transfer between two L2 accounts. */
export async function transfer(
  ctx: OperationContext,
  from: AztecAddress,
  to: AztecAddress,
  amount: bigint,
  resolveSpendMetadata: (nullified: NullificationEffectData) => Promise<SpendMetadata>,
): Promise<{ receipt: TxReceipt }> {
  const { wallet, node, signer, contract, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  const seedCapsule = buildSeedCapsule(contract.address);
  const resetCall = contract.methods.reset_note_index();
  const transferSimCall = contract.methods.transfer(from, to, amount).with({ capsules: [seedCapsule] });

  const simPayload = await new BatchCall(wallet, [resetCall, transferSimCall]).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from, fee }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const collected = collectTokenEffects(contract.address, simResult.offchainEffects);

  const spendMetadata = await Promise.all(collected.nullifiedNotes.map(resolveSpendMetadata));

  const tokenOperation = await buildTokenOperation(node, contract.address, anchorBlockHeader, collected, spendMetadata);

  const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } =
    await signer.signTokenOperation(tokenOperation);

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[i];
      return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );

  const transferCall = contract.methods
    .transfer(from, to, amount)
    .with({ capsules: [seedCapsule, buildStrictModeCapsule(contract.address), ...signatureCapsules] });
  const publishDaCall = contract.methods.publish_da().with({
    capsules: [
      buildTeeNotesCapsule(contract.address, teeNotes),
      buildTeeRequiredNullifiersCapsule(contract.address, requiredNullifiers),
      buildTeeMetadataCapsule(
        contract.address,
        new TEEMetadata(signer.publicKey.x, signer.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
      ),
      buildTeeExitMessageHashesCapsule(contract.address, exitMessageHashes),
    ],
  });

  const { receipt } = await new BatchCall(wallet, [resetCall, transferCall, publishDaCall]).send({ from, fee });
  return { receipt };
}

/**
 * L1->L2 deposit claim *and* an immediate L2->L2 transfer of the claimed amount, in a single
 * tx. The claim mints `recipient`'s note; the transfer in the same tx nullifies that note and
 * mints `to`'s note. Today the transfer's nullification refers to a note created in this
 * same tx (so `creationTxHash` on the nullification effect is `TxHash.ZERO`) — once
 * `collectTokenEffects` squashes create+nullify pairs, this becomes a regular operation
 * with only `to`'s note left.
 */
export async function claimAndTransfer(
  ctx: OperationContext,
  recipient: AztecAddress,
  to: AztecAddress,
  amount: bigint,
  sharedSecret: Fr,
  messageLeafIndex: bigint,
  messageKey: Fr,
  resolveSpendMetadata: (nullified: NullificationEffectData) => Promise<SpendMetadata>,
): Promise<{ receipt: TxReceipt }> {
  const { wallet, node, signer, contract, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  const seedCapsule = buildSeedCapsule(contract.address);
  const resetCall = contract.methods.reset_note_index();
  const claimSimCall = contract.methods
    .claim(recipient, amount, sharedSecret, new Fr(messageLeafIndex))
    .with({ capsules: [seedCapsule] });
  const transferSimCall = contract.methods.transfer(recipient, to, amount).with({ capsules: [seedCapsule] });

  const simPayload = await new BatchCall(wallet, [resetCall, claimSimCall, transferSimCall]).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from: recipient, fee }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const collected = collectTokenEffects(contract.address, simResult.offchainEffects);

  const anchorBlockHash = await anchorBlockHeader.hash();
  const witness = await node.getL1ToL2MessageMembershipWitness(anchorBlockHash, messageKey);
  if (!witness) {
    throw new Error(`No L1->L2 membership witness for deposit message ${messageKey}`);
  }
  const [witnessLeafIndex, siblingPath] = witness;
  if (witnessLeafIndex !== messageLeafIndex) {
    throw new Error(
      `Deposit witness leaf index ${witnessLeafIndex} does not match event leaf index ${messageLeafIndex}`,
    );
  }

  const spendMetadata = await Promise.all(collected.nullifiedNotes.map(resolveSpendMetadata));

  const tokenOperation = await buildTokenOperation(
    node,
    contract.address,
    anchorBlockHeader,
    collected,
    spendMetadata,
    {
      deposits: [{ recipient, amount, sharedSecret, messageLeafIndex, siblingPath: siblingPath.toTuple() }],
      exits: [],
    },
  );

  const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } =
    await signer.signTokenOperation(tokenOperation);

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[i];
      return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );
  // Transient (squashed-out) insertions still execute their `AssertedNote::create` path in the
  // contract, which calls `load_signature(randomness)` in strict mode. The note never lands in
  // anyone's PXE so `validate_note` never runs — a zero-filled signature is sufficient to make
  // the capsule load succeed.
  const dummyTransientSignatureCapsules = await Promise.all(
    collected.squashedTransientNotes.map(async note => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      return new Capsule(contract.address, slot, [Fr.zero(), Fr.zero(), Fr.zero(), Fr.zero()]);
    }),
  );

  const strictModeCapsule = buildStrictModeCapsule(contract.address);
  const allSignatureCapsules = [...signatureCapsules, ...dummyTransientSignatureCapsules];
  const claimCall = contract.methods
    .claim(recipient, amount, sharedSecret, new Fr(messageLeafIndex))
    .with({ capsules: [seedCapsule, strictModeCapsule, ...allSignatureCapsules] });
  const transferCall = contract.methods
    .transfer(recipient, to, amount)
    .with({ capsules: [seedCapsule, strictModeCapsule, ...allSignatureCapsules] });
  const publishDaCall = contract.methods.publish_da().with({
    capsules: [
      buildTeeNotesCapsule(contract.address, teeNotes),
      buildTeeRequiredNullifiersCapsule(contract.address, requiredNullifiers),
      buildTeeMetadataCapsule(
        contract.address,
        new TEEMetadata(signer.publicKey.x, signer.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
      ),
      buildTeeExitMessageHashesCapsule(contract.address, exitMessageHashes),
    ],
  });

  const { receipt } = await new BatchCall(wallet, [resetCall, claimCall, transferCall, publishDaCall]).send({
    from: recipient,
    fee,
  });
  return { receipt };
}

/**
 * L2->L1 withdraw initiation: burns notes on L2 and emits the L2->L1 exit message. Returns
 * the signed `tokenOperation` and `signOutput` so callers can resume on L1 once the burn
 * epoch is proven (see `withdraw_finalize`).
 */
export async function withdraw(
  ctx: OperationContext,
  from: AztecAddress,
  l1Recipient: EthAddress,
  amount: bigint,
  resolveSpendMetadata: (nullified: NullificationEffectData) => Promise<SpendMetadata>,
): Promise<WithdrawResult> {
  const { wallet, node, signer, contract, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  const seedCapsule = buildSeedCapsule(contract.address);
  const resetCall = contract.methods.reset_note_index();
  const withdrawSimCall = contract.methods.withdraw(from, l1Recipient, amount).with({ capsules: [seedCapsule] });

  const simPayload = await new BatchCall(wallet, [resetCall, withdrawSimCall]).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from, fee }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const collected = collectTokenEffects(contract.address, simResult.offchainEffects);

  const spendMetadata = await Promise.all(collected.nullifiedNotes.map(resolveSpendMetadata));

  const tokenOperation = await buildTokenOperation(
    node,
    contract.address,
    anchorBlockHeader,
    collected,
    spendMetadata,
    {
      deposits: [],
      exits: [{ l1Recipient, amount }],
    },
  );

  const signOutput = await signer.signTokenOperation(tokenOperation);
  const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } = signOutput;

  const signatureCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, i) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[i];
      return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
    }),
  );

  // The contract's `publish_withdrawal` reads the exit signature from this capsule
  // (keyed by withdraw content hash) and emits it in the public withdrawal log so
  // a third party can finalize from just the burn tx hash.
  const withdrawContentHash = getWithdrawContentHash(l1Recipient, amount);
  const exitSig = signOutput.exitSignatures[0];
  const withdrawalSignatureCapsule = new Capsule(
    contract.address,
    await poseidon2Hash([WITHDRAWAL_SIGNATURE_CAPSULE_SLOT, withdrawContentHash]),
    [exitSig.sLo, exitSig.sHi, exitSig.eLo, exitSig.eHi],
  );

  const withdrawCall = contract.methods.withdraw(from, l1Recipient, amount).with({
    capsules: [seedCapsule, buildStrictModeCapsule(contract.address), withdrawalSignatureCapsule, ...signatureCapsules],
  });
  const publishDaCall = contract.methods.publish_da().with({
    capsules: [
      buildTeeNotesCapsule(contract.address, teeNotes),
      buildTeeRequiredNullifiersCapsule(contract.address, requiredNullifiers),
      buildTeeMetadataCapsule(
        contract.address,
        new TEEMetadata(signer.publicKey.x, signer.publicKey.y, await tokenOperation.anchorBlockHeader.hash()),
      ),
      buildTeeExitMessageHashesCapsule(contract.address, exitMessageHashes),
    ],
  });

  const { receipt } = await new BatchCall(wallet, [resetCall, withdrawCall, publishDaCall]).send({ from, fee });
  return { receipt, tokenOperation, signOutput };
}
