// Byte-for-byte TypeScript mirror of
// `oxide_bridge_contract/src/content_hash.nr`. The Noir tests in
// `oxide_bridge_test/src/lib.nr` and the cross-chain e2e test together pin
// these two sides to the same output - if one drifts, either the Noir test or
// the e2e claim will fail loudly rather than silently producing a different
// `recipientHash`.

import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { AztecAddress } from '@aztec/stdlib/aztec-address';
import type { EthAddress } from '@aztec/foundation/eth-address';

// Bytes spell "OXIDE_BRIDGE_V1\0" - must match `DOMAIN_MAGIC` in content_hash.nr.
export const DOMAIN_MAGIC: Uint8Array = new Uint8Array([
  0x4f, 0x58, 0x49, 0x44, 0x45, 0x5f, 0x42, 0x52,
  0x49, 0x44, 0x47, 0x45, 0x5f, 0x56, 0x31, 0x00,
]);

function toBe32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function frToBe32(value: Fr): Uint8Array {
  return toBe32(value.toBigInt());
}

export function computeStealthTag(sharedSecret: Fr, recipient: AztecAddress): Fr {
  const bytes = new Uint8Array(64);
  bytes.set(frToBe32(sharedSecret), 0);
  bytes.set(frToBe32(recipient.toField()), 32);
  return sha256ToField([Buffer.from(bytes)]);
}

export function computeStealthRecipientHash(
  sharedSecret: Fr,
  recipient: AztecAddress,
  portal: EthAddress,
  l1ChainId: bigint,
): Fr {
  const tag = computeStealthTag(sharedSecret, recipient);

  const bytes = new Uint8Array(112);
  bytes.set(DOMAIN_MAGIC, 0);
  bytes.set(toBe32(l1ChainId), 16);
  bytes.set(frToBe32(portal.toField()), 48);
  bytes.set(frToBe32(tag), 80);
  return sha256ToField([Buffer.from(bytes)]);
}

// Mirrors `content_hash.nr::get_withdraw_content_hash` and Phase 4's
// `Portal.sol::withdraw` ABI-encode path: 4-byte selector from
// keccak256("withdraw(address,uint256)") followed by a 32-byte left-padded address
// and a 32-byte amount. EthAddress is serialized as its 20-byte address left-padded
// to 32 bytes, matching Solidity's `address` ABI slot.
export function computeWithdrawContentHash(l1Recipient: EthAddress, amount: bigint): Fr {
  const selector = keccak256(Buffer.from('withdraw(address,uint256)')).subarray(0, 4);

  const bytes = new Uint8Array(68);
  bytes.set(selector, 0);
  bytes.set(frToBe32(l1Recipient.toField()), 4);
  bytes.set(toBe32(amount), 36);
  return sha256ToField([Buffer.from(bytes)]);
}
