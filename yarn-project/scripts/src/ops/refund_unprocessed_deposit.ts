import { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { L1_TO_L2_MSG_SUBTREE_HEIGHT } from '@aztec/constants';
import { InboxContract } from '@aztec/ethereum/contracts';
import { MerkleTreeCalculator, shaMerkleHash } from '@aztec/foundation/trees';

import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { readFileSync } from 'node:fs';

import { load as loadAccount } from '../lib/account_store.js';
import { setupContext } from '../lib/setup.js';
import { driveUntilFreezeWitnessBlock } from '../lib/wait_freeze_archive.js';
import { recipientKeysFor } from './recipient_keys.js';

const SUBTREE_SIZE = 1 << L1_TO_L2_MSG_SUBTREE_HEIGHT;

/**
 * Sibling path for the deposit's inbox leaf, recomputed from the L1 Inbox's `MessageSent` events for the
 * leaf's subtree. The L1 `refundUnprocessedDeposit` proves the leaf is a member of an inbox subtree that
 * was never absorbed into L2 before the freeze.
 */
async function buildInboxSiblingPath(inbox: InboxContract, messageLeafIndex: bigint): Promise<Fr[]> {
  const subtreeIndex = Number(messageLeafIndex % BigInt(SUBTREE_SIZE));
  const checkpointNumber = messageLeafIndex / BigInt(SUBTREE_SIZE) + 1n;

  const logs = await inbox
    .getContract()
    .getEvents.MessageSent({ checkpointNumber }, { fromBlock: 0n, toBlock: 'latest' });
  const leaves = logs
    .sort((a, b) => Number(a.args.index! - b.args.index!))
    .map(log => Fr.fromString(log.args.hash!).toBuffer());

  const calculator = await MerkleTreeCalculator.create(L1_TO_L2_MSG_SUBTREE_HEIGHT, undefined, (l, r) =>
    Promise.resolve(shaMerkleHash(l, r)),
  );
  const tree = await calculator.computeTree(leaves);
  return tree.getSiblingPath(subtreeIndex).map(buf => Fr.fromBuffer(buf));
}

/**
 * Unprocessed-deposit refund on an already-frozen v4 portal: a deposit whose L1->L2 message was posted to
 * the inbox but NEVER pulled into a proven L2 block before the freeze. Reconstructs the deposit message
 * from the residual JSON, recomputes the inbox subtree sibling path, builds the TEE-signed finalisation +
 * `unprocessed_deposit_refund` Noir proof, and submits `OxidePortal.refundUnprocessedDeposit`.
 *
 * Usage: ops:refund-unprocessed-deposit <recipient-alias> <l1-recipient> <residual-json>
 */
async function main() {
  const alias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const residualFile = process.argv[4];
  if (!alias || !l1RecipientStr || !residualFile) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:refund-unprocessed-deposit <recipient-alias> <l1-recipient> <residual-json>',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const residual = JSON.parse(readFileSync(residualFile, 'utf8'));

  const { accounts, node, wallet, paymentMethod, teeSigner, portal, l2Token, l1Client } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
  });

  if (!(await portal.isFrozen())) {
    throw new Error(
      `Portal ${portal.address} is not frozen; the unprocessed-deposit refund is only available after freeze.`,
    );
  }

  // refundUnprocessedDeposit resolves the freeze archive, which needs the witness-reference block (freeze
  // checkpoint end + 1). Right after the freeze the L2 tip can still sit at the freeze checkpoint, so wait
  // for the tip to reach that block + 2, self-driving filler blocks if needed. Driving blocks past the
  // freeze cannot absorb this deposit's pre-freeze inbox leaf into the frozen archive the proof verifies
  // against, so the unprocessed-deposit invariant is preserved.
  await driveUntilFreezeWitnessBlock(portal, node, wallet, paymentMethod);

  const l2Recipient = accounts[alias].address;
  if (AztecAddress.fromStringUnsafe(residual.recipient).toString() !== l2Recipient.toString()) {
    throw new Error(`Residual recipient ${residual.recipient} != loaded ${alias} address ${l2Recipient.toString()}`);
  }
  const stored = loadAccount(alias);
  const { addressPreimage, masterTaggingSecretKey, masterNullifierHidingKey } = await recipientKeysFor(stored);

  const messageLeafIndex = BigInt(residual.messageLeafIndex);
  const { inboxAddress } = (await node.getNodeInfo()).l1ContractAddresses;
  const inbox = new InboxContract(l1Client, inboxAddress);
  const inboxSiblingPath = await buildInboxSiblingPath(inbox, messageLeafIndex);

  const amount = BigInt(residual.amount);
  console.log(`Refunding unprocessed deposit ${amount} for ${alias} → L1 ${l1Recipient.toString()}`);

  const { txHash } = await l1Ops.refundUnprocessedDeposit(
    { portal, node, signer: teeSigner, l2Token: l2Token.address },
    {
      l1Recipient,
      amount,
      sharedSecretSalt: Fr.fromString(residual.sharedSecretSalt),
      l2Recipient,
      l2RecipientAddressPreimage: addressPreimage,
      l2RecipientMasterTaggingSecretKey: masterTaggingSecretKey,
      l2RecipientMasterNullifierHidingKey: masterNullifierHidingKey,
      messageLeafIndex,
      inboxSiblingPath,
    },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 refundUnprocessedDeposit tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
