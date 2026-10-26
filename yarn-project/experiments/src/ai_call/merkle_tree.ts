import { type Address, type Hex, concat, encodePacked, getAddress, keccak256 } from 'viem';

/** One claim of a Uniswap `MerkleDistributor` airdrop. */
export interface AirdropClaim {
  account: Address;
  amount: bigint;
}

/** A claim with what `MerkleDistributor.claim` needs besides the account. */
export interface AirdropProof extends AirdropClaim {
  index: bigint;
  proof: Hex[];
}

function leaf(index: bigint, claim: AirdropClaim): Hex {
  return keccak256(encodePacked(['uint256', 'address', 'uint256'], [index, getAddress(claim.account), claim.amount]));
}

function combine(a: Hex, b: Hex): Hex {
  return keccak256(BigInt(a) <= BigInt(b) ? concat([a, b]) : concat([b, a]));
}

/**
 * The Merkle tree of Uniswap's `BalanceTree`: each leaf is `keccak256(index, account, amount)`, and each pair hashes in
 * sorted order, as OpenZeppelin's `MerkleProof.verify` expects. An odd node moves up a layer unchanged.
 */
export function airdropTree(claims: AirdropClaim[]): { root: Hex; proofs: AirdropProof[] } {
  if (claims.length === 0) {
    throw new Error('An airdrop needs at least one claim.');
  }
  const layers: Hex[][] = [claims.map((claim, i) => leaf(BigInt(i), claim))];
  while (layers[layers.length - 1].length > 1) {
    const below = layers[layers.length - 1];
    const above: Hex[] = [];
    for (let i = 0; i < below.length; i += 2) {
      above.push(i + 1 < below.length ? combine(below[i], below[i + 1]) : below[i]);
    }
    layers.push(above);
  }
  const proofs = claims.map((claim, i) => {
    const proof: Hex[] = [];
    let position = i;
    for (const layer of layers.slice(0, -1)) {
      const sibling = position % 2 === 0 ? position + 1 : position - 1;
      if (sibling < layer.length) {
        proof.push(layer[sibling]);
      }
      position = Math.floor(position / 2);
    }
    return { ...claim, account: getAddress(claim.account), index: BigInt(i), proof };
  });
  return { root: layers[layers.length - 1][0], proofs };
}

/** Recomputes the root from a proof, as `MerkleProof.verify` does. */
export function verifyAirdropProof(root: Hex, claim: AirdropProof): boolean {
  return claim.proof.reduce((node, sibling) => combine(node, sibling), leaf(claim.index, claim)) === root;
}
