import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import { ARCHIVE_HEIGHT } from '@aztec/constants';
import type { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';
import type { Tuple } from '@aztec/foundation/serialize';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { computeDepositMessageHash } from '@oxide/oxide-lib/deposit_message_hashing.js';
import type { PasskeyAccount } from '@oxide/oxide-lib/passkey.js';
import { computeUnprocessedDepositRefundAuthMessage } from '@oxide/oxide-lib/refund_auth.js';
import type { TeeSigner, UnprocessedDepositRefundFinalizationOutput } from '@oxide/oxide-lib/types.js';
import { generateUnprocessedDepositRefundProof } from '@oxide/refund-proof/index.js';

import type { ArchiveRef } from './archive_ref.js';
import { assertPasskeyAccountAddress } from './assert_passkey_account_address.js';
import type { ChainDataSource } from './chain_data_source.js';

const logger = createLogger('oxide-client:unprocessed_deposit');

export async function buildUnprocessedDepositRefundProof(
  portal: OxidePortalContract,
  args: {
    chain: ChainDataSource;
    signer: TeeSigner;
    l2Token: AztecAddress;
    frozenArchive: ArchiveRef;
    l1Recipient: EthAddress;
    amount: bigint;
    processorTip: bigint;
    sharedSecretSalt: Fr;
    l2Recipient: PasskeyAccount;
    l2RecipientMasterNullifierHidingKey: GrumpkinScalar;
    messageLeafIndex: bigint;
  },
): Promise<{ proof: Buffer; finalization: UnprocessedDepositRefundFinalizationOutput; publicInputs: Fr[] }> {
  await assertPasskeyAccountAddress(args.l2Recipient);
  const l2Recipient: AztecAddress = args.l2Recipient.address;

  const frozenTip = args.frozenArchive.checkpointEndBlockHeader;
  const frozenTipHash = await frozenTip.hash();

  logger.info(
    `Building unprocessed-deposit-refund witness for deposit leafIndex=${args.messageLeafIndex}, amount=${args.amount} against frozen archive ${args.frozenArchive.root}`,
  );

  const frozenTipMembershipWitness = await args.chain.getBlockHashMembershipWitness(
    args.frozenArchive.witnessReferenceBlockNumber,
    frozenTipHash,
  );
  if (!frozenTipMembershipWitness) {
    throw new Error(`Frozen tip ${frozenTipHash} is not in archive ${args.frozenArchive.root}`);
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
    recipient: l2Recipient,
    amount: args.amount,
    messageLeafIndex: new Fr(args.messageLeafIndex),
  });

  const authMessage = await computeUnprocessedDepositRefundAuthMessage(
    messageHash,
    args.l1Recipient,
    args.processorTip,
  );
  const auth = await args.l2Recipient.signer.sign(authMessage);

  const finalization = await args.signer.signUnprocessedDepositRefundFinalization({
    frozenArchiveRoot: args.frozenArchive.root,
    amount: args.amount,
    processorTip: args.processorTip,
    l1Recipient: args.l1Recipient,
    sharedSecretSalt: args.sharedSecretSalt,
    l2Recipient,
    l2RecipientPublicKeys: args.l2Recipient.publicKeys,
    l2RecipientInstance: args.l2Recipient.instance,
    l2RecipientPasskey: args.l2Recipient.signer.publicKey,
    l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
    messageLeafIndex: new Fr(args.messageLeafIndex),
    frozenTip,
    frozenTipMembershipWitness,
    auth,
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
      frozenTip,
      frozenTipSiblingPath: frozenTipMembershipWitness.siblingPath as Tuple<Fr, typeof ARCHIVE_HEIGHT>,
      l1Portal: portal.address,
      sharedSecretSalt: args.sharedSecretSalt,
      l2Recipient,
      l2RecipientPublicKeys: args.l2Recipient.publicKeys,
      l2RecipientInstance: args.l2Recipient.instance,
      l2RecipientPasskey: args.l2Recipient.signer.publicKey,
      l2RecipientNhkM: args.l2RecipientMasterNullifierHidingKey,
      auth,
    },
    { logger },
  );
  logger.info(`Generated unprocessed-deposit-refund proof (${proof.length} bytes)`);

  return { proof, finalization, publicInputs };
}
