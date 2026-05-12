import { EthAddress } from '@aztec/aztec.js/addresses';
import { waitForProven } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { BlockNumber } from '@aztec/foundation/branded-types';
import { retryUntil } from '@aztec/foundation/retry';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import { TxHash } from '@aztec/stdlib/tx';

import {
  fetchPublishedWithdrawal,
  getReferenceBlockHashForArchive,
  produceArchivedEffectsHints,
} from '@oxide/oxide-client/index.js';
import { fetchSignerApprovalWitness } from '@oxide/oxide-client/signer_approval.js';
import { getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';

import { type Hex, getAddress } from 'viem';

import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };
import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';

async function main() {
  const burnTxHashStr = process.argv[2];
  if (!burnTxHashStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:withdraw-finalize <burn-tx-hash>');
  }
  const burnTxHash = TxHash.fromString(burnTxHashStr);

  const ctx = await setupContext({ l1: true, tee: true });
  const teeSigner = ctx.teeSigner!;
  const portalAddr = env.portalAddress();
  const l2TokenAddr = env.l2TokenAddress();

  const burnReceipt = await ctx.node.getTxReceipt(burnTxHash);
  if (burnReceipt.blockNumber === undefined) {
    throw new Error(`Burn tx ${burnTxHashStr} has no blockNumber yet; was it mined?`);
  }

  console.log(`Reading published withdrawal data from burn tx ${burnTxHashStr}...`);
  const published = await fetchPublishedWithdrawal(ctx.node, burnTxHash);
  const { l1Recipient, amount, signature: exitSignature, anchorBlockHash: burnAnchorBlockHash } = published;
  console.log(`  recipient=${l1Recipient.toString()} amount=${amount}`);

  // Defense against a tampered log: recompute the content hash from the published (recipient,
  // amount) and assert the resulting L2->L1 message exists in the burn tx's outbox.
  const expectedContent = getWithdrawContentHash(l1Recipient, amount);
  const expectedMessageHash = computeL2ToL1MessageHash({
    l2Sender: l2TokenAddr,
    l1Recipient: EthAddress.fromString(portalAddr),
    content: expectedContent,
    rollupVersion: new Fr(BigInt(ctx.info.rollupVersion)),
    chainId: new Fr(BigInt(ctx.info.l1ChainId)),
  });

  const rollup = new RollupContract(ctx.l1Client, ctx.info.l1ContractAddresses.rollupAddress.toString());
  const burnBlock = await ctx.node.getBlock(BlockNumber(burnReceipt.blockNumber));
  if (!burnBlock) {
    throw new Error(`Could not fetch burn block ${burnReceipt.blockNumber}`);
  }
  const burnCheckpoint = burnBlock.checkpointNumber;

  console.log(`Waiting for burn tx ${burnTxHashStr} to be proven on L1 (checkpoint ${burnCheckpoint})...`);
  await waitForProven(ctx.node, burnReceipt, { provenTimeout: 60 * 60 });

  console.log('Fetching L2→L1 membership witness...');
  const witness = await retryUntil(
    () => computeL2ToL1MembershipWitness(ctx.node, expectedMessageHash, burnTxHash),
    'L2→L1 membership witness',
    0,
    15,
  );
  const epochNumber = BigInt(witness.epochNumber);
  const leafIndex = witness.leafIndex;
  const siblingPath = witness.siblingPath.toFields().map(field => field.toString() as Hex);

  console.log('Resolving archive for the burn checkpoint...');

  const archiveRoot = await rollup.archiveAt(burnCheckpoint);
  if (archiveRoot.isZero()) {
    throw new Error(`Archive for burn checkpoint ${burnCheckpoint} not yet committed on L1`);
  }

  const { effects, hints } = await produceArchivedEffectsHints(ctx.node, burnTxHash, archiveRoot);

  // The burn tx's block (hints.txEffectsHints.txBlockHeader) is already authenticated against
  // archiveRoot by checkAncestorEffectsHintsAtArchiveRoot, so the TEE uses its public data tree
  // root directly.
  const signerApprovalWitness = await fetchSignerApprovalWitness(
    ctx.node,
    l2TokenAddr,
    teeSigner.publicKey.x,
    teeSigner.publicKey.y,
    await hints.txEffectsHints.txBlockHeader.hash(),
  );

  const burnAnchorBlockHashMembershipWitness = await ctx.node.getBlockHashMembershipWitness(
    await getReferenceBlockHashForArchive(ctx.node, archiveRoot),
    burnAnchorBlockHash,
  );
  if (!burnAnchorBlockHashMembershipWitness) {
    throw new Error(`Burn anchor block ${burnAnchorBlockHash} is not in the archive ${archiveRoot}`);
  }

  const finalization = await teeSigner.signExitFinalization({
    archiveRoot,
    creationEffects: effects,
    hints,
    signature: exitSignature,
    exit: { l1Recipient, amount },
    anchorBlockHashMembershipWitness: burnAnchorBlockHashMembershipWitness,
    signerApprovalWitness,
  });

  if (!finalization.messageHash.equals(expectedMessageHash)) {
    throw new Error('Finalization message hash does not match expected L2→L1 message hash.');
  }

  console.log(`Submitting portal.withdraw on L1 → ${getAddress(l1Recipient.toString())}`);
  const withdrawHash = await ctx.l1Client.writeContract({
    address: portalAddr,
    abi: TEEPortalArtifact.abi,
    functionName: 'withdraw',
    args: [
      l1Recipient.toString(),
      amount,
      epochNumber,
      leafIndex,
      siblingPath,
      BigInt(burnCheckpoint),
      finalization.initiationDigest.toString(),
      finalization.signature.toString(),
    ],
  });
  await ctx.l1Client.waitForTransactionReceipt({ hash: withdrawHash });
  console.log(`Done. L1 withdraw tx: ${withdrawHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
