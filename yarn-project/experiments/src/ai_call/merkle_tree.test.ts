import { describe, expect, it } from '@jest/globals';
import { encodePacked, keccak256 } from 'viem';

import { airdropTree, verifyAirdropProof } from './merkle_tree.js';

const claims = [1, 2, 3, 4, 5].map(i => ({
  account: `0x${i.toString(16).padStart(40, '0')}` as const,
  amount: BigInt(i) * 10n ** 18n,
}));

describe('airdropTree', () => {
  it('gives every claim a proof of the root, also with an odd number of claims', () => {
    for (const count of [1, 2, 3, 5]) {
      const { root, proofs } = airdropTree(claims.slice(0, count));
      expect(proofs.every(proof => verifyAirdropProof(root, proof))).toBe(true);
    }
  });

  it('uses the BalanceTree leaf, so a changed amount fails', () => {
    const { root, proofs } = airdropTree(claims);
    expect(airdropTree(claims.slice(0, 1)).root).toBe(
      keccak256(encodePacked(['uint256', 'address', 'uint256'], [0n, claims[0].account, claims[0].amount])),
    );
    expect(verifyAirdropProof(root, { ...proofs[2], amount: proofs[2].amount + 1n })).toBe(false);
  });
});
