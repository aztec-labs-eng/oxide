import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';

// TS mirror of `asserted_token_contract/src/content_hash.nr`. Must stay byte-for-byte
// with the Noir side - the portal e2e pins this by driving the claim flow through it.

// "OXIDE_BRIDGE_V1\0" - matches `DOMAIN_MAGIC` in content_hash.nr.
const DOMAIN_MAGIC: Buffer = Buffer.from([
  0x4f, 0x58, 0x49, 0x44, 0x45, 0x5f, 0x42, 0x52, 0x49, 0x44, 0x47, 0x45, 0x5f, 0x56, 0x31, 0x00,
]);

export function computeStealthRecipientHash(messageSecret: Fr, recipient: AztecAddress): Fr {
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
