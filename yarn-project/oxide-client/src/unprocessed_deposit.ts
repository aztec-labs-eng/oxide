import { AztecAddress, CompleteAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';
import { derivePublicKeyFromSecretKey } from '@aztec/stdlib/keys';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { computeDepositMessageHash } from '@oxide/oxide-lib/deposit_message_hashing.js';
import type { TeeSigner, UnprocessedDepositRefundFinalizationOutput } from '@oxide/oxide-lib/types.js';
import { generateUnprocessedDepositRefundProof } from '@oxide/refund-proof/index.js';

import type { ArchiveRef } from './archive_ref.js';
import { PermanentError } from './errors.js';
import { signUnprocessedDepositRefundAuth } from './refund_signature.js';

const logger = createLogger('oxide-client:unprocessed_deposit');

export async function buildUnprocessedDepositRefundProof(
  portal: OxidePortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    l2Token: AztecAddress;
    frozenArchive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: UnprocessedDepositRefundFinalizationOutput; publicInputs: Fr[] }> {
  if (!args.l2RecipientAddressPreimage.address.equals(args.l2Recipient)) {
    throw new PermanentError(
      `l2RecipientAddressPreimage.address ${args.l2RecipientAddressPreimage.address} does not match l2Recipient ${args.l2Recipient}`,
    );
  }

  const anchorBlockHeader = args.frozenArchive.checkpointEndBlockHeader;
  const anchorBlockHash = await anchorBlockHeader.hash();

  logger.info(
    `Building unprocessed-deposit-refund witness for deposit leafIndex=${args.messageLeafIndex}, amount=${args.amount} against frozen archive ${args.frozenArchive.root}`,
  );

  const blockHeaderArchiveMembershipWitness = await args.node.getBlockHashMembershipWitness(
    args.frozenArchive.witnessReferenceBlockNumber,
    anchorBlockHash,
  );
  if (!blockHeaderArchiveMembershipWitness) {
    throw new Error(`Anchor block ${anchorBlockHash} is not in archive ${args.frozenArchive.root}`);
  }

  const [l2Portal, rollupVersion] = await Promise.all([portal.getL2Portal(), portal.getRollupVersion()]);
  const portalContext = {
    l1Portal: portal.address,
    l1ChainId: portal.getChainId(),
    l2Portal,
    rollupVersion,
  };
  const messageHash = await computeDepositMessageHash(portalContext, {
    sharedSecretSalt: args.sharedSecretSalt,
    recipient: args.l2Recipient,
    amount: args.amount,
    messageLeafIndex: new Fr(args.messageLeafIndex),
  });

  const l2RecipientTpkM = await derivePublicKeyFromSecretKey(args.l2RecipientMasterTaggingSecretKey);
  const authSignature = await signUnprocessedDepositRefundAuth(
    args.l2RecipientMasterTaggingSecretKey,
    l2RecipientTpkM,
    messageHash,
    args.l1Recipient,
    args.processorTip,
  );

  const finalization = await args.signer.signUnprocessedDepositRefundFinalization({
    frozenArchiveRoot: args.frozenArchive.root,
    amount: args.amount,
    processorTip: args.processorTip,
    l1Recipient: args.l1Recipient,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    l2RecipientTpkM,
    l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
    messageLeafIndex: new Fr(args.messageLeafIndex),
    blockHeader: anchorBlockHeader,
    blockHeaderArchiveMembershipWitness,
    authSignature,
  });

  logger.info(`Generating real unprocessed-deposit-refund Noir proof`);
  const { proof, publicInputs } = await generateUnprocessedDepositRefundProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l2Token: args.l2Token,
      frozenArchiveRoot: args.frozenArchive.root,
      amount: args.amount,
      processorTip: args.processorTip,
      l1Recipient: args.l1Recipient,
      messageHash: finalization.messageHash,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      blockHeader: anchorBlockHeader,
      blockHeaderArchiveSiblingPath: blockHeaderArchiveMembershipWitness.siblingPath as Tuple<
        Fr,
        typeof ARCHIVE_HEIGHT
      >,
      l1Portal: portal.address,
      sharedSecretSalt: args.sharedSecretSalt,
      l2Recipient: args.l2Recipient,
      l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
      l2RecipientTpkM,
      l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
      authSignature,
    },
    { logger },
  );
  logger.info(`Generated unprocessed-deposit-refund proof (${proof.length} bytes)`);

  return { proof, finalization, publicInputs };
}
