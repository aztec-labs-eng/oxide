import { L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec-labs/constants';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import { MembershipWitness } from '@aztec-labs/foundation/trees';
import type { BlockHeader } from '@aztec-labs/stdlib/tx';

import { computeSignerRegistrationMessageHash } from '@oxide/oxide-lib/hash.js';
import type { TEEMetadata } from '@oxide/oxide-lib/types.js';

import type { ChainDataSource } from './chain_data_source.js';
import { type L1ToL2MessageLog, fetchHistoricalL1ToL2MessageWitness } from './l1_to_l2_history.js';

/**
 * Fetches the L1->L2 witness of the `metadata` signer's `teeRegistry` registration at `referenceBlock`. When the node
 * cannot read the world state of `referenceBlock`, for example because it pruned that history, and `history` is given,
 * the witness is rebuilt from the node's current tree.
 */
export async function fetchSignerRegistrationWitness(
  chain: Pick<ChainDataSource, 'getL1ToL2MessageMembershipWitness'>,
  teeRegistry: EthAddress,
  metadata: TEEMetadata,
  referenceBlock: BlockHeader,
  history?: L1ToL2MessageLog,
): Promise<MembershipWitness<typeof L1_TO_L2_MSG_TREE_HEIGHT>> {
  const messageHash = computeSignerRegistrationMessageHash(
    {
      teeRegistry,
      l1ChainId: referenceBlock.globalVariables.chainId.toBigInt(),
      rollupVersion: referenceBlock.globalVariables.version.toBigInt(),
    },
    metadata.publicKey(),
    metadata.registrationLeafIndex,
  );
  const referenceBlockHash = await referenceBlock.hash();
  let witness: Awaited<ReturnType<typeof chain.getL1ToL2MessageMembershipWitness>>;
  try {
    witness = await chain.getL1ToL2MessageMembershipWitness(referenceBlockHash, messageHash);
  } catch (err) {
    if (!history) {
      throw err;
    }
    return await fetchHistoricalL1ToL2MessageWitness(chain, history, messageHash, referenceBlock);
  }
  if (!witness) {
    throw new Error(
      `No L1->L2 witness for the registration of signer key=${metadata.publicKey().toString().slice(0, 18)}...` +
        ` on TeeRegistry ${teeRegistry} at leaf ${metadata.registrationLeafIndex}`,
    );
  }
  const [leafIndex, siblingPath] = witness;
  return MembershipWitness.fromSiblingPath(leafIndex, siblingPath);
}
