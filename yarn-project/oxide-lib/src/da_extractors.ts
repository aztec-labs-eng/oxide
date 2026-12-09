// The tx signature packing and the withdrawal message hash log helpers that clients use. The rest of this module is in `@oxide/oxide-lib-tee/da_extractors.js`, which this module re-exports.
// The enclave does not use this code, so a change here does not change the enclave PCR0.
import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';

import { DA_PAYLOAD_OFFSET, TX_SIGNATURE_FIELDS, computeSiloedDaTag } from '@oxide/oxide-lib-tee/da_extractors.js';
import { TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG } from '@oxide/oxide-lib-tee/oxide_constants.gen.js';
import { LMS_SIGNATURE_LENGTH } from '@oxide/oxide-lib-tee/tee_lms.js';

import { packBytesToFields } from './field_bytes.js';

export * from '@oxide/oxide-lib-tee/da_extractors.js';

/** The fields of the tx signature DA component, as the token emits them. Inverse of `extractTxSignature`. */
export function packTxSignature(signature: Buffer): Fr[] {
  if (signature.length !== LMS_SIGNATURE_LENGTH) {
    throw new Error(`An LMS signature must be ${LMS_SIGNATURE_LENGTH} bytes, got ${signature.length}`);
  }
  return packBytesToFields(signature, TX_SIGNATURE_FIELDS);
}

/** The tag of the private logs that carry the withdrawal message hashes of `l2Token`, siloed with the token. */
export function computeSiloedWithdrawalMessageHashesTag(l2Token: AztecAddress): Promise<Fr> {
  return computeSiloedDaTag(l2Token, TEE_WITHDRAWAL_MESSAGE_HASHES_DA_TAG);
}

/** The withdrawal message hashes of one DA log, given its emitted fields with the siloed tag first. */
export function decodeWithdrawalMessageHashesLog(fields: Fr[]): Fr[] {
  return fields.slice(DA_PAYLOAD_OFFSET);
}
