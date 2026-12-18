import { Fr } from '@aztec-labs/aztec.js/fields';
import { PRIVATE_LOG_SIZE_IN_FIELDS } from '@aztec-labs/constants';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { BlockHash } from '@aztec-labs/stdlib/block';
import { PrivateLog } from '@aztec-labs/stdlib/logs';

import { manifestDigest, manifestFields } from '../attested_operation.js';
import { computeSiloedDaTag } from '../da_extractors.js';
import { OPERATION_MANIFEST_DA_TAG } from '../oxide_constants.gen.js';

export const manifest = {
  anchorBlockHash: new BlockHash(new Fr(2)),
  tokenAddress: AztecAddress.fromFieldUnsafe(new Fr(3)),
  l1Portal: EthAddress.fromField(new Fr(4)),
  teeRegistry: EthAddress.fromField(new Fr(5)),
  inputNullifiers: [new Fr(6), new Fr(7)],
  outputCommitments: [new Fr(8), new Fr(9)],
  withdrawalHashes: [new Fr(10)],
};

export async function publication(registrationIndex = 16, group = manifest) {
  const digest = await manifestDigest(group);
  const tag = await computeSiloedDaTag(group.tokenAddress, OPERATION_MANIFEST_DA_TAG);
  const fields = [...manifestFields(group), ...[11, 12, 13, 14, 2, registrationIndex].map(n => new Fr(n))];
  const log = (index: number, values: Fr[]) =>
    new PrivateLog(
      [
        tag,
        digest,
        new Fr(index),
        ...values,
        ...Array.from({ length: PRIVATE_LOG_SIZE_IN_FIELDS - values.length - 3 }, () => Fr.ZERO),
      ] as PrivateLog['fields'],
      values.length + 3,
    );
  return { digest, logs: [log(0, fields.slice(0, 12)), log(1, fields.slice(12))] };
}
