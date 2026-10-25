import { EthAddress } from '@aztec-labs/aztec.js/addresses';

import { load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import { getPasskeyTestAccountData } from '@oxide/deploy-lib/passkey_test_account/index.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { signRefundDestinationOf } from '@oxide/oxide-client/sign_refund_destination.js';
import { MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { parseExecutorCall } from './executor_call.js';

// Pack notes into batches bounded by size with MAX_FROZEN_NOTES_PER_REFUND
// and by amount with the portal's transaction amount cap
function batchNotes<T extends { amount: { toBigInt(): bigint } }>(notes: T[], txAmountCap: bigint): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let sum = 0n;
  for (const note of notes) {
    const amt = note.amount.toBigInt();
    if (current.length > 0 && (current.length >= MAX_FROZEN_NOTES_PER_REFUND || sum + amt > txAmountCap)) {
      batches.push(current);
      current = [];
      sum = 0n;
    }
    current.push(note);
    sum += amt;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

async function main() {
  const ownerAlias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  if (!ownerAlias || !l1RecipientStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:withdraw-frozen-notes <owner-alias> <l1-recipient>');
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);

  const { accounts, node, teeSigner, portal, l2Token } = await setupContext({
    aliases: [ownerAlias],
    tee: true,
    portal: true,
    l2Token: true,
  });
  const owner = accounts[ownerAlias];
  const stored = loadAccount(ownerAlias);
  const { account: ownerAccount } = await getPasskeyTestAccountData(stored.secret, stored.salt);

  if (!(await portal.isFrozen())) {
    throw new Error(`Portal ${portal.address} is not frozen; the frozen-notes path is only available after freeze.`);
  }

  const resolveSpendMetadata = (nullified: { creationTxHash: Parameters<typeof buildSpendMetadataFor>[1] }) =>
    buildSpendMetadataFor(ownerAlias, nullified.creationTxHash);

  console.log(`Enumerating frozen-notes candidates for ${ownerAlias}...`);
  const refundableNotes = await getRefundableFrozenNotes(portal, l2Token, node, owner.address, resolveSpendMetadata);
  if (refundableNotes.length === 0) {
    throw new Error(`${ownerAlias} has no spendable notes on ${l2Token.address.toString()}`);
  }

  const txAmountCap = await portal.getTxAmountCap();
  const batches = batchNotes(refundableNotes, txAmountCap);
  console.log(
    `Refunding ${refundableNotes.length} note(s) in ${batches.length} batch(es) → L1 ${l1Recipient.toString()}`,
  );

  const executorCall = parseExecutorCall(process.argv, l1Recipient);
  // The signature covers every refund with this executor call, so all batches use it.
  const refundDestinationSignature = await signRefundDestinationOf(ownerAccount.signer, executorCall);

  // Batches hold disjoint notes and each L1 refund marks its notes spent, so a crash mid-loop is resumable: a
  // re-run re-enumerates and discovery drops the already-refunded notes.
  for (const [i, notesToRefund] of batches.entries()) {
    const amount = notesToRefund.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
    console.log(`  batch ${i + 1}/${batches.length}: ${notesToRefund.length} note(s), total ${amount}`);
    const { txHash } = await l1Ops.refundFrozenNotes(
      { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
      {
        owner: ownerAccount,
        executorCall,
        notesToRefund,
        resolveSpendMetadata,
        refundDestinationSignature,
      },
      { waitForReceipt: true },
    );
    console.log(`  batch ${i + 1} done: ${txHash}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
