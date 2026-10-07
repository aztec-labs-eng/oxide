import { Fr } from '@aztec-labs/aztec.js/fields';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { Buffer32 } from '@aztec-labs/foundation/buffer';
import { padArrayEnd } from '@aztec-labs/foundation/collection';
import { RevertCode } from '@aztec-labs/stdlib/avm';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { computeL2ToL1MessageHash, computeNoteHashNonce, computeUniqueNoteHash } from '@aztec-labs/stdlib/hash';
import { PrivateLog, SiloedTag, Tag } from '@aztec-labs/stdlib/logs';
import { TxEffect, TxHash } from '@aztec-labs/stdlib/tx';

import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { computeSiloedNoteHash } from '@oxide/oxide-lib/hash.js';
import {
  TEE_METADATA_DA_TAG,
  TEE_NOTES_DA_TAG,
  TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG,
} from '@oxide/oxide-lib/oxide_constants.gen.js';
import {
  type K1NoteSignature,
  type OutboxWithdrawal,
  type PortalDomain,
  type SecpPublicKey,
  splitSecpCoord,
} from '@oxide/oxide-lib/types.js';
import { buildNoteOperationDigest, buildWithdrawalOperationDigest } from '@oxide/tee-enclave/digest.js';
import { Secp256k1Signer, publicKeyFromPrivateKey } from '@oxide/tee-enclave/libsecp256k1_signer.js';
import { k1SignatureToK1NoteSignature } from '@oxide/tee-enclave/signer.js';

import type { SyntheticOwner } from './accounts.js';

export const CREATION_TEE_REGISTRATION_LEAF_INDEX = 0n;

/** The secp256k1 identity playing "the TEE that signed the creation operation" in fabricated history. */
export class CreationTee {
  readonly publicKey: SecpPublicKey;
  private readonly signer: Secp256k1Signer;

  constructor(privateKey: Buffer32 = Buffer32.random()) {
    this.signer = new Secp256k1Signer(privateKey);
    const full = publicKeyFromPrivateKey(privateKey.buffer);
    this.publicKey = {
      x: Buffer32.fromBuffer(full.subarray(1, 33)),
      y: Buffer32.fromBuffer(full.subarray(33, 65)),
    };
  }

  sign(digest: Fr): K1NoteSignature {
    return k1SignatureToK1NoteSignature(this.signer.sign(Buffer32.fromBuffer(digest.toBuffer())));
  }
}

export interface FabricatedNote {
  owner: SyntheticOwner;
  amount: Fr;
  randomness: Fr;
  siloedNoteHash: Fr;
  /** Nonce-mixed hash as it lands in the tx's note hashes — what a frozen-notes refund authorises over. */
  uniqueNoteHash: Fr;
  /** Creation-TEE attestation over this note; the enclave verifies it before signing the spend. */
  signature: K1NoteSignature;
}

/** A withdrawal the fabricated creation tx emitted, with the creation TEE's attestation over it. */
export interface FabricatedWithdrawal {
  withdrawal: OutboxWithdrawal;
  messageHash: Fr;
  signature: K1NoteSignature;
}

export interface CreationTx {
  effect: TxEffect;
  notes: FabricatedNote[];
  withdrawals: FabricatedWithdrawal[];
}

const DA_PAYLOAD_FIELDS_PER_LOG = PRIVATE_LOG_SIZE_IN_FIELDS - 1;

async function daLog(tag: bigint, payload: Fr[], l2Portal: AztecAddress): Promise<PrivateLog> {
  const siloedTag = (await SiloedTag.computeFromTagAndApp(new Tag(new Fr(tag)), l2Portal)).value;
  const fields = [siloedTag, ...payload];
  return PrivateLog.from({
    fields: padArrayEnd(fields, Fr.ZERO, PRIVATE_LOG_SIZE_IN_FIELDS),
    emittedLength: fields.length,
  });
}

/**
 * Synthetic creation tx: unique note hashes derived from the tx's first nullifier, tagged metadata + tee-note DA
 * logs, and a creation-TEE signature per note — everything `validateSpends` re-verifies when the note is spent.
 * The metadata anchors to `metadataAnchorHash`, which the history builder places in the anchor block's archive.
 */
export async function buildCreationTx(args: {
  portal: PortalDomain;
  creationTee: CreationTee;
  metadataAnchorHash: Fr;
  /** Owner of every note the tx creates. */
  owner: SyntheticOwner;
  amounts: bigint[];
  /** Withdrawals the tx emits — as L2->L1 messages, as a DA log, and inside every signature's preimage. */
  withdrawals?: OutboxWithdrawal[];
}): Promise<CreationTx> {
  const { portal, creationTee, metadataAnchorHash, owner } = args;
  const l2Portal = portal.l2Token;
  const requestedWithdrawals = args.withdrawals ?? [];
  const withdrawalMessageHashes = requestedWithdrawals.map(w =>
    computeL2ToL1MessageHash({
      l2Sender: portal.l2Token,
      l1Recipient: portal.l1Portal,
      content: getWithdrawContentHash(w.executor, w.userPayloadHash, w.amount, w.proverTip, w.randomness),
      rollupVersion: new Fr(portal.rollupVersion),
      chainId: new Fr(portal.l1ChainId),
    }),
  );

  const notes = await Promise.all(
    args.amounts.map(async amount => {
      const randomness = Fr.random();
      const siloedNoteHash = await computeSiloedNoteHash({
        amount,
        owner: owner.completeAddress.address,
        randomness,
        l2Portal,
      });
      return { owner, amount: new Fr(amount), randomness, siloedNoteHash };
    }),
  );

  const siloedNoteHashes = notes.map(n => n.siloedNoteHash);
  const firstNullifier = Fr.random();
  const noteHashes = await Promise.all(
    siloedNoteHashes.map(async (siloed, i) =>
      computeUniqueNoteHash(await computeNoteHashNonce(firstNullifier, i), siloed),
    ),
  );

  const x = splitSecpCoord(creationTee.publicKey.x);
  const y = splitSecpCoord(creationTee.publicKey.y);
  const privateLogs = [
    await daLog(
      TEE_METADATA_DA_TAG,
      [x.hi, x.lo, y.hi, y.lo, metadataAnchorHash, new Fr(CREATION_TEE_REGISTRATION_LEAF_INDEX)],
      l2Portal,
    ),
  ];
  for (let i = 0; i < siloedNoteHashes.length; i += DA_PAYLOAD_FIELDS_PER_LOG) {
    privateLogs.push(await daLog(TEE_NOTES_DA_TAG, siloedNoteHashes.slice(i, i + DA_PAYLOAD_FIELDS_PER_LOG), l2Portal));
  }
  if (withdrawalMessageHashes.length > 0) {
    privateLogs.push(await daLog(TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG, withdrawalMessageHashes, l2Portal));
  }

  const effect = new TxEffect(
    RevertCode.OK,
    TxHash.fromField(Fr.random()),
    Fr.ZERO,
    noteHashes,
    [firstNullifier],
    withdrawalMessageHashes,
    [],
    privateLogs,
    [],
    [],
  );

  const digestInput = {
    anchorBlockHash: new BlockHash(metadataAnchorHash),
    tokenAddress: l2Portal,
    l1Portal: portal.l1Portal,
    teeRegistry: portal.teeRegistry,
    requiredNullifiers: [],
    siloedNoteHashes,
    withdrawalMessageHashes,
  };
  const signedNotes = await Promise.all(
    notes.map(async (note, i) => ({
      ...note,
      uniqueNoteHash: noteHashes[i],
      signature: creationTee.sign(
        await buildNoteOperationDigest({ ...digestInput, siloedNoteHash: note.siloedNoteHash }),
      ),
    })),
  );

  const signedWithdrawals = await Promise.all(
    requestedWithdrawals.map(async (withdrawal, i) => ({
      withdrawal,
      messageHash: withdrawalMessageHashes[i],
      signature: creationTee.sign(
        await buildWithdrawalOperationDigest({ ...digestInput, messageHash: withdrawalMessageHashes[i] }),
      ),
    })),
  );

  return { effect, notes: signedNotes, withdrawals: signedWithdrawals };
}
