import { AztecAddress, CompleteAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';

import { generateUnprocessedMessageEscapeDoorProof } from '@oxide/escape-door-proof/index.js';
import type { TEEPortalContract } from '@oxide/l1-contracts';
import { computeClaimMessageHash } from '@oxide/oxide-lib/hash.js';
import type { TeeSigner, UnprocessedMessageEscapeDoorFinalizationOutput } from '@oxide/oxide-lib/types.js';

import type { ArchiveRef } from './archive_ref.js';
import { signUnprocessedMessageRefundAuth } from './escape_door_signature.js';

const logger = createLogger('oxide-client:unprocessed_message');

export async function buildUnprocessedMessageEscapeDoorProof(
  portal: TEEPortalContract,
  args: {
    node: AztecNode;
    signer: TeeSigner;
    l2Token: AztecAddress;
    frozenArchive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
    messageSecret: Fr;
    l2Recipient: AztecAddress;
    l2RecipientAddressPreimage: CompleteAddress;
    l2RecipientMasterTaggingSecretKey: GrumpkinScalar;
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: UnprocessedMessageEscapeDoorFinalizationOutput }> {
  if (!args.l2RecipientAddressPreimage.address.equals(args.l2Recipient)) {
    throw new Error(
      `l2RecipientAddressPreimage.address ${args.l2RecipientAddressPreimage.address} does not match l2Recipient ${args.l2Recipient}`,
    );
  }

  const anchorBlock = args.frozenArchive.checkpointEndBlock;
  const anchorBlockHash = await anchorBlock.hash();

  logger.info(
    `Building unprocessed-message-escape-door witness for deposit leafIndex=${args.messageLeafIndex}, amount=${args.amount} against frozen archive ${args.frozenArchive.root}`,
  );

  const archiveAnchorBlockHash = await args.frozenArchive.witnessReferenceBlock.hash();
  const blockHeaderArchiveMembershipWitness = await args.node.getBlockHashMembershipWitness(
    archiveAnchorBlockHash,
    anchorBlockHash,
  );
  if (!blockHeaderArchiveMembershipWitness) {
    throw new Error(`Anchor block ${anchorBlockHash} is not in archive ${args.frozenArchive.root}`);
  }

  const l2Bridge = AztecAddress.fromField(await portal.getL2Bridge());
  const bridge = {
    l1Portal: portal.address,
    l1ChainId: portal.getChainId(),
    l2Bridge,
    rollupVersion: await portal.getRollupVersion(),
  };
  const messageHash = computeClaimMessageHash(bridge, {
    messageSecret: args.messageSecret,
    recipient: args.l2Recipient,
    amount: args.amount,
    messageLeafIndex: new Fr(args.messageLeafIndex),
  });

  const signature = await signUnprocessedMessageRefundAuth(
    args.l2RecipientMasterTaggingSecretKey,
    args.l2RecipientAddressPreimage.publicKeys.masterTaggingPublicKey,
    messageHash,
    args.l1Recipient,
  );

  const finalization = await args.signer.signUnprocessedMessageEscapeDoorFinalization({
    frozenArchiveRoot: args.frozenArchive.root,
    amount: args.amount,
    l1Recipient: args.l1Recipient,
    messageSecret: args.messageSecret,
    l2Recipient: args.l2Recipient,
    l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
    messageLeafIndex: new Fr(args.messageLeafIndex),
    blockHeader: anchorBlock.header,
    blockHeaderArchiveMembershipWitness,
    authSignature: signature,
  });

  logger.info(`Generating real unprocessed-message-escape-door Noir proof`);
  const proof = await generateUnprocessedMessageEscapeDoorProof(
    {
      chainId: portal.getChainId(),
      rollupVersion: await portal.getRollupVersion(),
      l2Token: args.l2Token,
      frozenArchiveRoot: args.frozenArchive.root,
      amount: args.amount,
      l1Recipient: args.l1Recipient,
      messageHash: finalization.messageHash,
      messageLeafIndex: new Fr(args.messageLeafIndex),
      blockHeader: anchorBlock.header,
      blockHeaderArchiveSiblingPath: blockHeaderArchiveMembershipWitness.siblingPath as Tuple<
        Fr,
        typeof ARCHIVE_HEIGHT
      >,
      l1Portal: portal.address,
      messageSecret: args.messageSecret,
      l2Recipient: args.l2Recipient,
      l2RecipientAddressPreimage: args.l2RecipientAddressPreimage,
      signature,
    },
    { logger },
  );
  logger.info(`Generated unprocessed-message-escape-door proof (${proof.length} bytes)`);

  return { proof, finalization };
}
