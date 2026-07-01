// TS mirrors of the Noir hash helpers in `oxide_lib/src/recipient_hash.nr` and
// `asserted_token_lib/src/content_hash.nr`.
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';

import { DOMAIN_MAGIC } from './oxide_constants.gen.js';

export function computeRecipientHash(messageSecret: Fr, recipient: AztecAddress): Fr {
  const bytes = Buffer.concat([DOMAIN_MAGIC, messageSecret.toBuffer(), recipient.toField().toBuffer()]);
  return sha256ToField([bytes]);
}

export function getClaimContentHash(recipientHash: Fr, amount: bigint): Fr {
  const selector = keccak256(Buffer.from('claim(bytes32,uint256)')).subarray(0, 4);
  const bytes = Buffer.concat([selector, recipientHash.toBuffer(), new Fr(amount).toBuffer()]);
  return sha256ToField([bytes]);
}

export function getWithdrawContentHash(
  l1Recipient: EthAddress,
  amount: bigint,
  processorTip: bigint,
  proverTip: bigint,
  randomness: Fr,
): Fr {
  const selector = keccak256(Buffer.from('tippedWithdraw(address,uint256,uint256,uint256,uint256)')).subarray(0, 4);
  const bytes = Buffer.concat([
    selector,
    l1Recipient.toField().toBuffer(),
    new Fr(amount).toBuffer(),
    new Fr(processorTip).toBuffer(),
    new Fr(proverTip).toBuffer(),
    randomness.toBuffer(),
  ]);
  return sha256ToField([bytes]);
}
