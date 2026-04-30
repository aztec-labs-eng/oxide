import { EthAddress } from '@aztec/aztec.js/addresses';
import { waitForProven } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { BlockNumber, CheckpointNumber } from '@aztec/foundation/branded-types';
import { BlockHash } from '@aztec/stdlib/block';
import { computeL2ToL1MessageHash } from '@aztec/stdlib/hash';
import { computeL2ToL1MembershipWitness } from '@aztec/stdlib/messaging';
import { getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';
import { produceAncestorEffectsHints } from '@oxide/tee/produce_ancestor_effects_hints.js';
import type { GrumpkinPoseidonSignature } from '@oxide/tee/grumpkin_schnorr.js';

import { type Hex, getAddress } from 'viem';

import TEEPortalArtifact from '../../../../l1-contracts/out/TEEPortal.sol/TEEPortal.json' with { type: 'json' };

import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';

interface ResumeBlob {
  burnTxHash: string;
  l1Recipient: string;
  amount: string;
  anchorBlockHash: string;
  exitSignature: { sLo: string; sHi: string; eLo: string; eHi: string };
}

function decodeResumeBlob(blob: string): ResumeBlob {
  try {
    return JSON.parse(Buffer.from(blob, 'base64').toString('utf8')) as ResumeBlob;
  } catch (err) {
    throw new Error(`Could not decode resume blob; check the value printed by withdraw-initiate. (${err})`);
  }
}

async function sleep(ms: number) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function resolveArchiveForCheckpoint(
  node: AztecNode,
  rollup: RollupContract,
  checkpointNumber: CheckpointNumber,
) {
  for (;;) {
    const root = await rollup.archiveAt(checkpointNumber);
    if (!root.equals(Fr.ZERO)) {
      const checkpointEndBlock = await node.getBlockByArchive(root);
      if (checkpointEndBlock) {
        const witnessReferenceBlock = await node.getBlock(BlockNumber(checkpointEndBlock.number + 1));
        if (witnessReferenceBlock?.header.lastArchive.root.equals(root)) {
          return { checkpointNumber, root, checkpointEndBlock, witnessReferenceBlock };
        }
      }
    }
    await sleep(15_000);
  }
}

async function main() {
  const fromAlias = process.argv[2];
  const blobArg = process.argv[3];
  if (!fromAlias || !blobArg) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:withdraw-finalize <from-alias> <resume-blob>');
  }
  const blob = decodeResumeBlob(blobArg);
  const burnTxHash = blob.burnTxHash;
  const l1Recipient = EthAddress.fromString(blob.l1Recipient);
  const amount = BigInt(blob.amount);
  const anchorBlockHash = BlockHash.fromString(blob.anchorBlockHash);

  const ctx = await setupContext({ aliases: [fromAlias], l1: true, tee: true });
  const teeSigner = ctx.teeSigner!;
  const portalAddr = env.portalAddress();
  const l2TokenAddr = env.l2TokenAddress();

  const { TxHash } = await import('@aztec/stdlib/tx');
  const burnTxHashObj = TxHash.fromString(burnTxHash);
  const burnReceipt = await ctx.node.getTxReceipt(burnTxHashObj);
  if (burnReceipt.blockNumber === undefined) {
    throw new Error(`Burn tx ${burnTxHash} has no blockNumber yet; was it mined?`);
  }

  const expectedContent = await getWithdrawContentHash(l1Recipient, amount);
  const expectedMessageHash = await computeL2ToL1MessageHash({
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

  console.log(`Waiting for burn tx ${burnTxHash} to be proven on L1 (checkpoint ${burnCheckpoint})...`);
  await waitForProven(ctx.node, burnReceipt, { provenTimeout: 60 * 60 });

  console.log('Fetching L2→L1 membership witness...');
  let witness: Awaited<ReturnType<typeof computeL2ToL1MembershipWitness>>;
  for (;;) {
    witness = await computeL2ToL1MembershipWitness(ctx.node, expectedMessageHash, burnTxHashObj);
    if (witness) break;
    await sleep(15_000);
  }
  const epochNumber = BigInt(witness.epochNumber);
  const leafIndex = witness.leafIndex;
  const siblingPath = witness.siblingPath.toFields().map(field => field.toString() as Hex);

  console.log('Resolving archive for the burn checkpoint...');
  const archive = await resolveArchiveForCheckpoint(ctx.node, rollup, burnCheckpoint);

  const archiveAnchorBlockHash = await archive.witnessReferenceBlock.hash();
  const operationAnchorBlockHash = anchorBlockHash;
  const anchorBlockHashMembershipWitness = await ctx.node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    operationAnchorBlockHash,
  );
  if (!anchorBlockHashMembershipWitness) {
    throw new Error(
      `Operation anchor block ${operationAnchorBlockHash} is not in archive ${archive.root}.`,
    );
  }

  const { effects, hints } = await produceAncestorEffectsHints(ctx.node, burnTxHashObj, archiveAnchorBlockHash);

  const exitSignature: GrumpkinPoseidonSignature = {
    sLo: Fr.fromHexString(blob.exitSignature.sLo),
    sHi: Fr.fromHexString(blob.exitSignature.sHi),
    eLo: Fr.fromHexString(blob.exitSignature.eLo),
    eHi: Fr.fromHexString(blob.exitSignature.eHi),
  };

  const finalization = await teeSigner.signExitFinalization({
    archiveRoot: archive.root,
    creationEffects: effects,
    hints,
    signature: exitSignature,
    exit: { l1Recipient, amount },
    anchorBlockHashMembershipWitness,
  });

  if (!finalization.messageHash.equals(expectedMessageHash.toBuffer())) {
    throw new Error('Finalization message hash does not match expected L2→L1 message hash.');
  }

  console.log(`Submitting portal.withdraw on L1 → ${getAddress(l1Recipient.toString())}`);
  const withdrawHash = await ctx.l1Client.writeContract({
    address: portalAddr,
    abi: TEEPortalArtifact.abi,
    functionName: 'withdraw',
    args: [
      l1Recipient.toString() as Hex,
      amount,
      epochNumber,
      leafIndex,
      siblingPath,
      BigInt(archive.checkpointNumber),
      `0x${finalization.initiationDigest.toString('hex')}` as Hex,
      `0x${finalization.signature.toString('hex')}` as Hex,
    ],
  });
  await ctx.l1Client.waitForTransactionReceipt({ hash: withdrawHash });
  console.log(`Done. L1 withdraw tx: ${withdrawHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
