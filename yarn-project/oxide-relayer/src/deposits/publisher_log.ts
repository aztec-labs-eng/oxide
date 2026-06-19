import { EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { FieldReader } from '@aztec/foundation/serialize';

/**
 * Tag `publish_resolution` (publisher_contract/src/main.nr) places at the start of the published
 * creation-args log. Must match `CREATION_ARGS_PUBLISHING_TAG` there.
 */
export const DEPOSIT_CREATION_ARGS_TAG = sha256ToField([Buffer.from('depositCreationArgs')]);

/**
 * Index of the payload tag in the log's field array. Field 0 is the contract-siloed note tag; field 1
 * is the payload discriminator (mirrors the withdrawal publishing log).
 */
const TAG_INDEX = 1;

export interface DepositCreationArgs {
  recipientHash: Fr;
  recoveryAddress: EthAddress;
  depositPool: EthAddress;
  subsidyManager: EthAddress;
}

/** True iff `fields` is a creation-args log emitted by the Publisher. */
export function isDepositCreationLog(fields: Fr[]): boolean {
  return fields.length > TAG_INDEX && fields[TAG_INDEX].equals(DEPOSIT_CREATION_ARGS_TAG);
}

/** Decode the `(recipientHash, recovery, pool, subsidy)` a creation-args log carries. */
export function decodeDepositCreationLog(fields: Fr[]): DepositCreationArgs {
  if (!isDepositCreationLog(fields)) {
    throw new Error('log is not a deposit creation-args log');
  }
  const reader = new FieldReader(fields);
  reader.skip(TAG_INDEX + 1);
  return {
    recipientHash: reader.readField(),
    recoveryAddress: reader.readObject(EthAddress),
    depositPool: reader.readObject(EthAddress),
    subsidyManager: reader.readObject(EthAddress),
  };
}
