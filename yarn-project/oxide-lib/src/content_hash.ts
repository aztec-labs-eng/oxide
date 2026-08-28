// TS mirror of the withdraw content hash in `oxide_token_lib/src/content_hash.nr`.
import { keccak256 } from '@aztec/foundation/crypto/keccak';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';

const MAX_U128 = (1n << 128n) - 1n;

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

/** Hash the committed user payload for a future withdraw-and-execute message. */
export function getUserPayloadHash(userPayload: Buffer): Fr {
  return sha256ToField([userPayload]);
}

/**
 * Compute the future withdraw-and-execute content hash.
 *
 * This helper does not change the current withdrawal message or API.
 */
export function getWithdrawAndExecuteContentHash(
  executor: EthAddress,
  userPayloadHash: Fr,
  amount: bigint,
  proverTip: bigint,
  randomness: Fr,
): Fr {
  assertU128('amount', amount);
  assertU128('proverTip', proverTip);
  const selector = keccak256(Buffer.from('withdrawAndExecute(address,bytes32,uint256,uint256,uint256)')).subarray(0, 4);
  const bytes = Buffer.concat([
    selector,
    executor.toField().toBuffer(),
    userPayloadHash.toBuffer(),
    new Fr(amount).toBuffer(),
    new Fr(proverTip).toBuffer(),
    randomness.toBuffer(),
  ]);
  return sha256ToField([bytes]);
}

function assertU128(name: string, value: bigint): void {
  if (value < 0n || value > MAX_U128) {
    throw new Error(`${name} must fit in u128, got ${value}.`);
  }
}
