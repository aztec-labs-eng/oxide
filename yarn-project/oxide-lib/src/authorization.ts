// The deposit authorization: the L2 to L1 message that lets one L1 depositor make an authorized deposit into a portal.
// TS mirror of `l1-contracts/src/core/lib/AuthorizationLib.sol` and of `authorization_content_hash` in
// `noir-projects/deposit_auth_contract/src/content_hash.nr`.
// The enclave does not use this code, so it is not in `@oxide/oxide-lib-tee`.
import { keccak256 } from '@aztec-labs/foundation/crypto/keccak';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { Fr } from '@aztec-labs/foundation/curves/bn254';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { AztecAddress } from '@aztec-labs/stdlib/aztec-address';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';

const MAX_U64 = (1n << 64n) - 1n;
const MAX_U128 = (1n << 128n) - 1n;

/** What one authorization permits at one portal. */
export interface DepositAuthorization {
  /** The L1 address that deposits. The portal accepts the authorization only from this caller. */
  depositor: EthAddress;
  /** The commitment to the Aztec account that receives each deposit. */
  recipientCommitment: Fr;
  /** The largest amount of one deposit, in the units of the portal's token. */
  maxAmount: bigint;
  /** The time, in Unix seconds, after which the portal rejects the authorization. */
  deadline: bigint;
}

/** The sender and the recipient of the message, and the network that carries it. */
export interface DepositAuthorizationDomain {
  /** The L2 contract that sends the message. */
  depositAuth: AztecAddress;
  /** The L1 portal that receives the message. */
  l1Portal: EthAddress;
  l1ChainId: bigint;
  rollupVersion: bigint;
}

/** The content of the message: a 4-byte selector, then four 32-byte words. */
export function authorizationContentHash(authorization: DepositAuthorization): Fr {
  assertInRange('maxAmount', authorization.maxAmount, MAX_U128, 'u128');
  assertInRange('deadline', authorization.deadline, MAX_U64, 'u64');
  const selector = keccak256(Buffer.from('authorize(address,bytes32,uint256,uint256)')).subarray(0, 4);
  return sha256ToField([
    Buffer.concat([
      selector,
      authorization.depositor.toField().toBuffer(),
      authorization.recipientCommitment.toBuffer(),
      new Fr(authorization.maxAmount).toBuffer(),
      new Fr(authorization.deadline).toBuffer(),
    ]),
  ]);
}

/** The leaf of the message in the L2 to L1 message tree. The portal proves that this leaf is in a root. */
export function authorizationLeaf(domain: DepositAuthorizationDomain, authorization: DepositAuthorization): Fr {
  return computeL2ToL1MessageHash({
    l2Sender: domain.depositAuth,
    l1Recipient: domain.l1Portal,
    content: authorizationContentHash(authorization),
    rollupVersion: new Fr(domain.rollupVersion),
    chainId: new Fr(domain.l1ChainId),
  });
}

function assertInRange(name: string, value: bigint, max: bigint, type: string): void {
  if (value < 0n || value > max) {
    throw new Error(`${name} must fit in ${type}, got ${value}.`);
  }
}
