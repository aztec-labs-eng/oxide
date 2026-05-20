// Unprocessed-deposit-exit client helpers: for an L1->L2 deposit whose message hit the L1 inbox
// but was never absorbed into a proven L2 block before the portal froze (the "frozen rollup
// inbox lag" edge case, GK-593), build the TEE-signed finalisation + real Noir proof and submit
// `TEEPortal.withdrawUnprocessedMessage` to refund the locked ERC20 on L1.
//
// The L1 portal's two-layer check (inbox membership + Noir boundary against the freeze block's
// `next_available_leaf_index`) needs both an L1 inbox sibling path and a Noir witness; the
// helper builds both and bundles them.
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import { BlockNumber } from '@aztec/foundation/branded-types';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';

import { generateUnprocessedMessageEscapeDoorProof } from '@oxide/escape-door-proof/index.js';
import type { TEEPortalContract } from '@oxide/l1-contracts';
import type { TeeSigner, UnprocessedMessageEscapeDoorFinalizationOutput } from '@oxide/oxide-lib/types.js';

const logger = createLogger('oxide-client:unprocessed_message');

/**
 * Build the TEE-signed `finalization` and the real unprocessed-message-exit Noir proof against
 * `archive` (the freeze archive). Pure client-side - no L1 calls. Pair with
 * `portal.withdrawUnprocessedMessage(...)` (or `l1Ops.withdrawUnprocessedMessage`) to submit.
 *
 * The caller supplies the original deposit's `(sharedSecret, l2Recipient, amount,
 * messageLeafIndex)` and the freeze block info; the helper looks up the freeze block header,
 * computes the message hash, builds the TEE attestation, and runs the Noir prover.
 */
export async function buildUnprocessedMessageEscapeDoorProof(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    /** L2 token contract address. Bound into the deposit's L1->L2 message hash. */
    contract: AztecAddress;
    /** Pinned freeze archive root the proof + signature verify against. */
    archiveRoot: Fr;
    /** L2 block number of the last block in the proven freeze checkpoint (= `portal.$freezeBlockNumber()`). */
    freezeBlockNumber: bigint;
    /** L1 address that will be refunded. */
    l1Recipient: EthAddress;
    /** Original deposit's locked amount. Must equal what the L1 portal escrowed. */
    amount: bigint;
    /** Stealth secret the depositor passed at deposit time. */
    sharedSecret: Fr;
    /** L2 recipient bound into the deposit's stealth recipient hash. */
    l2Recipient: AztecAddress;
    /** `leafIndex` from the deposit's `Deposit` event. */
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: UnprocessedMessageEscapeDoorFinalizationOutput }> {
  // 1. Fetch the freeze block (the only acceptable anchor for this circuit).
  const freezeBlock = await args.node.getBlock(BlockNumber(Number(args.freezeBlockNumber)));
  if (!freezeBlock) {
    throw new Error(`Freeze block ${args.freezeBlockNumber} is not on the node yet`);
  }
  const freezeBlockHash = await freezeBlock.hash();

  logger.info(
    `Building unprocessed-message-exit witness for deposit leafIndex=${args.messageLeafIndex}, amount=${args.amount} against freeze archive ${args.archiveRoot} (block ${args.freezeBlockNumber})`,
  );

  // 2. Freeze block must be in the freeze archive. Find the witness-reference block: the block
  //    whose `lastArchive.root == archiveRoot`. The witness-reference block sits immediately
  //    after the freeze block in checkpoint order.
  const witnessReferenceBlock = await args.node.getBlockByArchive(args.archiveRoot);
  if (!witnessReferenceBlock) {
    throw new Error(`No L2 block found whose archive matches ${args.archiveRoot}`);
  }
  // The freeze block's hash must be a leaf of the freeze archive.
  const anchorBlockHashMembershipWitness = await args.node.getBlockHashMembershipWitness(
    await witnessReferenceBlock.hash(),
    freezeBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(`Freeze block ${freezeBlockHash} is not in archive ${args.archiveRoot}`);
  }

  // 3. TEE attestation. The signer rebinds {l1Portal, l2Bridge, chainId, rollupVersion} from its
  //    bound bridge context, recomputes message_hash, and re-checks the boundary condition.
  const finalization = await args.signer.signUnprocessedMessageEscapeDoorFinalization({
    archiveRoot: args.archiveRoot,
    amount: args.amount,
    l1Recipient: args.l1Recipient,
    sharedSecret: args.sharedSecret,
    l2Recipient: args.l2Recipient,
    messageLeafIndex: new Fr(args.messageLeafIndex),
    freezeBlockNumber: args.freezeBlockNumber,
    anchorBlockHeader: freezeBlock.header,
    anchorBlockHashMembershipWitness,
  });

  // 4. Noir proof over the same witness set.
  logger.info(`Generating real unprocessed-message-exit Noir proof`);
  const proof = await generateUnprocessedMessageEscapeDoorProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      contractAddress: args.contract,
      archiveRoot: args.archiveRoot,
      amount: args.amount,
      l1Recipient: args.l1Recipient,
      messageHash: finalization.messageHash,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      freezeBlockNumber: args.freezeBlockNumber,
      blockHeader: freezeBlock.header,
      blockHeaderArchiveSiblingPath: anchorBlockHashMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portal.address,
      sharedSecret: args.sharedSecret,
      l2Recipient: args.l2Recipient,
    },
    { logger },
  );
  logger.info(`Generated unprocessed-message-exit proof (${proof.length} bytes)`);

  return { proof, finalization };
}
