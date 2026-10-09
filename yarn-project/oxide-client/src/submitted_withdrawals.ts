import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { MAX_PRIVATE_LOGS_PER_TX } from '@aztec-labs/constants';

import { getUserPayloadHash, getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import type { K1NoteSignature, SignTokenOperationOutput, TokenOperation } from '@oxide/oxide-lib/types.js';
import {
  type WithdrawalFinalizationData,
  getFinalizationDataContentHash,
} from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import {
  type WithdrawalRecoveryData,
  chunkRecoveryData,
  decodeRecoveryData,
  encodeRecoveryData,
} from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import type { WithdrawOperation } from './l2_operations.js';
import type { WithdrawalInTx } from './withdrawal_in_tx.js';

/** A submitted withdrawal: where to find it, its finalization data, its owner, and the owner's private data. */
export interface SubmittedWithdrawal extends WithdrawalInTx {
  owner: AztecAddress;
  privateData: Buffer;
}

const ZERO_SIGNATURE: K1NoteSignature = { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO };

/**
 * The finalization data of the simulation pass, before the TEE signs: the randomness and the signature are zero. Both
 * have fixed encoded widths, so the request and the recovery data built from it have their final sizes.
 */
export function simulationFinalizationData(op: WithdrawOperation): WithdrawalFinalizationData {
  return {
    executor: op.executor,
    amount: op.amount,
    proverTip: op.proverTip,
    randomness: Fr.ZERO,
    signature: ZERO_SIGNATURE,
    userPayload: op.userPayload,
  };
}

/** The recovery data that the token emits for `op`, in the default format. */
export function recoveryDataOf(
  op: WithdrawOperation,
  finalizationData: WithdrawalFinalizationData,
): WithdrawalRecoveryData {
  return { finalizationData, privateData: op.privateData ?? Buffer.alloc(0) };
}

/**
 * Throw if the recovery events of the withdrawals do not fit in the private logs of one tx. Only the recovery events
 * are counted: the note logs use the same limit, and proving fails if they push the tx over it.
 */
export function assertRecoveryChunksFitInTx(withdrawOps: WithdrawOperation[]): void {
  const chunkCount = withdrawOps.reduce((sum, op, k) => {
    const encoded = encodeRecoveryData(recoveryDataOf(op, simulationFinalizationData(op)), k);
    return sum + chunkRecoveryData(encoded).length;
  }, 0);
  if (chunkCount > MAX_PRIVATE_LOGS_PER_TX) {
    throw new Error(
      `Withdrawal recovery needs ${chunkCount} private logs, over the ${MAX_PRIVATE_LOGS_PER_TX}-log tx limit. ` +
        'Reduce the batch or the payloads.',
    );
  }
}

/**
 * The finalization data of each withdraw operation, with the randomness of its withdrawal effect and its TEE
 * signature, in withdrawal index order. The token emits withdrawal effects in operation order, so effect `k` belongs to
 * withdraw operation `k`. Throws unless the recovery data that the owner will decode gives the withdrawal that the tx
 * commits to, at the size that the simulation pass used.
 */
export function signedFinalizationData(
  withdrawOps: WithdrawOperation[],
  tokenOperation: Pick<TokenOperation, 'withdrawals'>,
  signOutput: Pick<SignTokenOperationOutput, 'withdrawalMessageHashes' | 'withdrawalSignatures'>,
): WithdrawalFinalizationData[] {
  const effects = tokenOperation.withdrawals;
  const { withdrawalMessageHashes, withdrawalSignatures } = signOutput;
  if (effects.length !== withdrawOps.length || withdrawalMessageHashes.length !== withdrawOps.length) {
    throw new Error(
      `submit: ${withdrawOps.length} withdraw operation(s) produced ${effects.length} withdrawal ` +
        `effect(s) and ${withdrawalMessageHashes.length} attested message(s)`,
    );
  }
  return withdrawOps.map((op, k) => {
    const effect = effects[k];
    if (
      !effect.executor.equals(op.executor) ||
      !effect.userPayloadHash.equals(getUserPayloadHash(op.userPayload)) ||
      effect.amount !== op.amount ||
      effect.proverTip !== op.proverTip
    ) {
      throw new Error(`submit: withdrawal effect ${k} does not match its withdraw operation`);
    }
    const signature = withdrawalSignatures[k];
    if (!signature) {
      throw new Error(`submit: no withdrawal signature at index ${k}`);
    }
    const simulation = simulationFinalizationData(op);
    const signed = { ...simulation, randomness: effect.randomness, signature };

    const encoded = encodeRecoveryData(recoveryDataOf(op, signed), k);
    if (encoded.body.length !== encodeRecoveryData(recoveryDataOf(op, simulation), k).body.length) {
      throw new Error(`submit: recovery data ${k} changed size after signing`);
    }
    const decoded = decodeRecoveryData(encoded).finalizationData;
    if (!getUserPayloadHash(decoded.userPayload).equals(effect.userPayloadHash)) {
      throw new Error(`submit: recovery data ${k} does not reproduce its user payload hash`);
    }
    const effectContentHash = getWithdrawContentHash(
      effect.executor,
      effect.userPayloadHash,
      effect.amount,
      effect.proverTip,
      effect.randomness,
    );
    if (!getFinalizationDataContentHash(decoded).equals(effectContentHash)) {
      throw new Error(`submit: recovery data ${k} does not reproduce its content hash`);
    }
    return signed;
  });
}
