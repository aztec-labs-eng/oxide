import type { Hex } from 'viem';

/** A zero commitment opens to no account, so the funds that the contract cannot deliver would be stuck. */
export function assertRecoveryCommitment(recoveryCommitment: Hex): void {
  if (BigInt(recoveryCommitment) === 0n) {
    throw new Error('recoveryCommitment must be nonzero');
  }
}
