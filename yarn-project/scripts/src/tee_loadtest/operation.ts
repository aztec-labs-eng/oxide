import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';
import { BlockHeader } from '@aztec/stdlib/tx';

import { buildRefundAuthorization } from '@oxide/oxide-client/refund_signature.js';
import type { RpcMethod } from '@oxide/oxide-lib/codec.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { computeDepositMessageHash } from '@oxide/oxide-lib/deposit_message_hashing.js';
import { buildPlainExecutorCall, encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';
import {
  computeFrozenDepositRefundAuthMessage,
  computeFrozenNotesRefundAuthMessage,
  computeUnprocessedDepositRefundAuthMessage,
} from '@oxide/oxide-lib/refund_auth_message.js';
import type {
  FrozenDepositRefundFinalizationInput,
  FrozenNotesRefundFinalizationInput,
  NoteData,
  OutboxWithdrawal,
  SpendValidationData,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
  WithdrawalFinalizationInput,
} from '@oxide/oxide-lib/types.js';

import { type SyntheticOwner, ownerPasskey } from './accounts.js';
import type { HistoryFile, Variant } from './corpus.js';
import type { DepositHistory, SpendHistory, SpendableNote } from './history.js';

/** One request: which enclave RPC to call, and the params to send it. */
export interface FabricatedRequest {
  method: RpcMethod;
  params: unknown;
}

/** Refunds pay no processor tip — it only shifts value between recipients, never changing the work the enclave does. */
/** Every fabricated refund routes through the plain executor, which pays `l1Recipient` and no relayer tip. */
function buildExecutorCall(variant: Variant) {
  return buildPlainExecutorCall({ executor: variant.refundExecutor, recipient: variant.l1Recipient });
}

function pickDistinct(indexes: number[], poolSize: number): number[] {
  const picked = indexes.map(i => i % poolSize);
  if (new Set(picked).size !== picked.length) {
    throw new Error(`indexes ${indexes} collide modulo pool size ${poolSize}`);
  }
  return picked;
}

function spendValidationData(history: SpendHistory, note: SpendableNote): SpendValidationData {
  return {
    note: {
      amount: note.amount.toBigInt(),
      owner: note.owner.completeAddress.address,
      randomness: note.randomness,
    },
    ownerAddressPreimage: note.owner.completeAddress,
    masterNullifierHidingKey: note.owner.masterNullifierHidingKey,
    hints: {
      anchorRelation: { kind: 'txBlockIsAnchor' },
      txEffectsHints: { ...history.sharedHints, txIndexInBlock: note.txIndexInBlock },
    },
    signature: note.signature,
    anchorBlockHashMembershipWitness: history.anchorBlockHashMembershipWitness,
    signerApprovalWitness: history.signerApprovalWitness,
  };
}

/**
 * Split the operation's input value across its outputs — one signature per output, so the count is a cost knob.
 * Each output takes an equal share and the first absorbs the remainder, keeping `sum(in) == sum(out)` exactly.
 * Per-output randomness comes from the variant, which keeps every note hash and withdrawal message hash distinct.
 */
function buildOutputs(total: bigint, variant: Variant): { createdNotes: NoteData[]; withdrawals: OutboxWithdrawal[] } {
  const count = variant.noteRandomness.length + variant.withdrawalRandomness.length;
  if (count === 0) {
    if (total !== 0n) {
      throw new Error(`operation has input value ${total} but no outputs to absorb it`);
    }
    return { createdNotes: [], withdrawals: [] };
  }
  if (total < BigInt(count)) {
    throw new Error(`input value ${total} cannot be split across ${count} outputs`);
  }
  const share = total / BigInt(count);
  const amounts = Array.from({ length: count }, (_, i) => share + (i === 0 ? total % BigInt(count) : 0n));

  const createdNotes = variant.noteRandomness.map((randomness, i) => ({
    amount: amounts[i],
    owner: variant.l2Owner,
    randomness,
  }));
  const withdrawals = variant.withdrawalRandomness.map((randomness, i) => {
    const userPayload = encodePlainWithdrawalPayload({
      recipient: variant.l1Recipient,
      relayerTip: 0n,
      fpcBeneficiary: EthAddress.ZERO,
      fpcCut: 0n,
    });
    return {
      executor: EthAddress.random(),
      userPayloadHash: getUserPayloadHash(userPayload),
      amount: amounts[createdNotes.length + i],
      proverTip: 0n,
      randomness,
    };
  });
  return { createdNotes, withdrawals };
}

/** Spends one fabricated note per index; the variant decides how many notes/withdrawals absorb the value. */
export function buildSpendOperation(history: SpendHistory, variant: Variant): TokenOperation {
  const spent = pickDistinct(variant.indexes, history.notes.length).map(i => history.notes[i]);
  const total = spent.reduce((acc, s) => acc + s.amount.toBigInt(), 0n);
  return {
    anchorBlockHeader: history.anchorBlockHeader,
    spentNotes: spent.map(note => spendValidationData(history, note)),
    deposits: [],
    ...buildOutputs(total, variant),
  };
}

/** Spends one fabricated deposit per index; the variant decides how many notes/withdrawals absorb the value. */
export function buildDepositOperation(history: DepositHistory, variant: Variant): TokenOperation {
  const deposits = pickDistinct(variant.indexes, history.deposits.length).map(i => history.deposits[i]);
  const total = deposits.reduce((acc, d) => acc + d.amount, 0n);
  return {
    anchorBlockHeader: history.anchorBlockHeader,
    spentNotes: [],
    deposits,
    ...buildOutputs(total, variant),
  };
}

/** Empty operation (balance 0 == 0): measures transport + HPKE + dispatch overhead. */
export function buildNoopOperation(anchorBlockHeader: BlockHeader = BlockHeader.empty()): TokenOperation {
  return { anchorBlockHeader, spentNotes: [], createdNotes: [], deposits: [], withdrawals: [] };
}

/** The public keys and instance preimage that hash to `owner`'s address, with its passkey authorization. */
async function passkeyBinding(owner: SyntheticOwner, authMessage: Fr) {
  return {
    publicKeys: owner.completeAddress.publicKeys,
    instance: owner.instance,
    auth: await buildRefundAuthorization({ kind: 'passkey', signer: ownerPasskey(owner) }, authMessage),
  };
}

/**
 * Notes stranded by a freeze: spent against the frozen archive tip, each proven unspent there, with one WebAuthn
 * assertion by their owner's passkey over the payout.
 */
export async function buildFrozenNotesRefund(
  history: SpendHistory,
  variant: Variant,
): Promise<FrozenNotesRefundFinalizationInput> {
  const spent = pickDistinct(variant.indexes, history.notes.length).map(i => history.notes[i]);
  const owner = spent[0].owner;
  if (spent.some(note => !note.owner.completeAddress.address.equals(owner.completeAddress.address))) {
    throw new Error('frozen-notes refund needs notes of a single owner');
  }
  const executorCall = buildExecutorCall(variant);
  const authMessage = await computeFrozenNotesRefundAuthMessage(
    spent.map(note => note.uniqueNoteHash),
    executorCall.executor,
    getUserPayloadHash(executorCall.userPayload),
  );
  const binding = await passkeyBinding(owner, authMessage);

  return {
    frozenArchiveRoot: history.frozenArchiveRoot,
    frozenTip: history.anchorBlockHeader,
    frozenTipMembershipWitness: history.tipWitness,
    notes: spent.map(note => spendValidationData(history, note)),
    executor: executorCall.executor,
    userPayloadHash: getUserPayloadHash(executorCall.userPayload),
    lowNullifierMembershipWitnesses: spent.map(() => history.absentNullifierWitness),
    owner: owner.completeAddress.address,
    ownerPublicKeys: binding.publicKeys,
    ownerInstance: binding.instance,
    auth: binding.auth,
  };
}

/** A deposit absorbed into L2 state but never spent, recovered against the frozen archive tip. */
export async function buildFrozenDepositRefund(
  history: DepositHistory,
  variant: Variant,
): Promise<FrozenDepositRefundFinalizationInput> {
  const index = variant.indexes[0] % history.deposits.length;
  const deposit = history.deposits[index];
  const recipient = history.recipients[index];
  const messageHash = await computeDepositMessageHash(history.portalContext, {
    sharedSecretSalt: deposit.sharedSecretSalt,
    recipient: deposit.recipient,
    amount: deposit.amount,
    messageLeafIndex: new Fr(deposit.messageLeafIndex),
  });
  const executorCall = buildExecutorCall(variant);
  const authMessage = await computeFrozenDepositRefundAuthMessage(
    messageHash,
    executorCall.executor,
    getUserPayloadHash(executorCall.userPayload),
  );
  const binding = await passkeyBinding(recipient, authMessage);

  return {
    frozenArchiveRoot: history.frozenArchiveRoot,
    frozenTip: history.anchorBlockHeader,
    frozenTipMembershipWitness: history.tipWitness,
    amount: deposit.amount,
    executor: executorCall.executor,
    userPayloadHash: getUserPayloadHash(executorCall.userPayload),
    sharedSecretSalt: deposit.sharedSecretSalt,
    l2Recipient: deposit.recipient,
    l2RecipientPublicKeys: binding.publicKeys,
    l2RecipientInstance: binding.instance,
    l2RecipientNhkM: deposit.masterNullifierHidingKey,
    messageMembershipWitness: history.depositMessageWitnesses[index],
    lowNullifierMembershipWitness: history.absentNullifierWitness,
    auth: binding.auth,
  };
}

/** A deposit the rollup never absorbed, proven unprocessed by a leaf index past the message tree's frontier. */
export async function buildUnprocessedDepositRefund(
  history: DepositHistory,
  variant: Variant,
): Promise<UnprocessedDepositRefundFinalizationInput> {
  const index = variant.indexes[0] % history.deposits.length;
  const deposit = history.deposits[index];
  const recipient = history.recipients[index];
  const messageLeafIndex = new Fr(history.unprocessedLeafIndexBase + index);
  const messageHash = await computeDepositMessageHash(history.portalContext, {
    sharedSecretSalt: deposit.sharedSecretSalt,
    recipient: deposit.recipient,
    amount: deposit.amount,
    messageLeafIndex,
  });
  const executorCall = buildExecutorCall(variant);
  const authMessage = await computeUnprocessedDepositRefundAuthMessage(
    messageHash,
    executorCall.executor,
    getUserPayloadHash(executorCall.userPayload),
  );
  const binding = await passkeyBinding(recipient, authMessage);

  return {
    frozenArchiveRoot: history.frozenArchiveRoot,
    frozenTip: history.anchorBlockHeader,
    frozenTipMembershipWitness: history.tipWitness,
    amount: deposit.amount,
    executor: executorCall.executor,
    userPayloadHash: getUserPayloadHash(executorCall.userPayload),
    sharedSecretSalt: deposit.sharedSecretSalt,
    l2Recipient: deposit.recipient,
    l2RecipientPublicKeys: binding.publicKeys,
    l2RecipientInstance: binding.instance,
    l2RecipientNhkM: deposit.masterNullifierHidingKey,
    messageLeafIndex,
    auth: binding.auth,
  };
}

/** One withdrawal the fabricated creation tx emitted, finalized against the archive holding that block. */
export function buildWithdrawalFinalization(history: SpendHistory, variant: Variant): WithdrawalFinalizationInput {
  if (history.createdWithdrawals.length === 0) {
    throw new Error('history emitted no withdrawals — regenerate with --creation-withdrawals > 0');
  }
  const emitted = history.createdWithdrawals[variant.indexes[0] % history.createdWithdrawals.length];
  return {
    archiveRoot: history.frozenArchiveRoot,
    hints: { archiveMembershipWitness: history.tipWitness, txEffectsHints: history.archivedHints },
    signature: emitted.signature,
    messageHash: emitted.messageHash,
    anchorBlockHashMembershipWitness: history.frozenMetadataAnchorWitness,
    signerApprovalWitness: history.signerApprovalWitness,
  };
}

export async function assembleRequest(history: HistoryFile, variant: Variant): Promise<FabricatedRequest> {
  switch (history.kind) {
    case 'spend':
      return { method: 'signTokenOperation', params: buildSpendOperation(history, variant) };
    case 'deposit':
      return { method: 'signTokenOperation', params: buildDepositOperation(history, variant) };
    case 'noop':
      return { method: 'signTokenOperation', params: buildNoopOperation(history.anchorBlockHeader) };
    case 'frozen-notes-refund':
      return { method: 'signFrozenNotesRefundFinalization', params: await buildFrozenNotesRefund(history, variant) };
    case 'frozen-deposit-refund':
      return {
        method: 'signFrozenDepositRefundFinalization',
        params: await buildFrozenDepositRefund(history, variant),
      };
    case 'unprocessed-deposit-refund':
      return {
        method: 'signUnprocessedDepositRefundFinalization',
        params: await buildUnprocessedDepositRefund(history, variant),
      };
    case 'withdrawal-finalization':
      return { method: 'signWithdrawalFinalization', params: buildWithdrawalFinalization(history, variant) };
  }
}
