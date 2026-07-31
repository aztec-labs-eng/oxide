// TS mirror of `oxide_lib/src/recipient_commitment.nr`.
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';

import { DOM_SEP__RECIPIENT_COMMITMENT } from './oxide_constants.gen.js';

export function computeRecipientCommitment(sharedSecretSalt: Fr, recipient: AztecAddress): Fr {
  return sha256ToField([
    new Fr(DOM_SEP__RECIPIENT_COMMITMENT).toBuffer(),
    sharedSecretSalt.toBuffer(),
    recipient.toBuffer(),
  ]);
}
