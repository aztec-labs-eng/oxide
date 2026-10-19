import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import type { Fr } from '@aztec-labs/foundation/curves/bn254';

export function getUserPayloadHash(userPayload: Buffer): Fr {
  return sha256ToField([userPayload]);
}
