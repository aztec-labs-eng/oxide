import { EthAddress } from '@aztec/aztec.js/addresses';

import {
  MAX_FROZEN_NOTES_PER_REFUND,
  getFrozenNotesRefundCandidates,
  isFrozenNoteWithdrawn,
} from '@oxide/oxide-client/frozen_notes.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { setupContext } from '../lib/setup.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { driveUntilFreezeWitnessBlock } from '../lib/wait_freeze_archive.js';

async function main() {
  const ownerAlias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  if (!ownerAlias || !l1RecipientStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:withdraw-frozen-notes <owner-alias> <l1-recipient>');
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);

  const { accounts, node, wallet, paymentMethod, teeSigner, portal, l2Token } = await setupContext({
    aliases: [ownerAlias],
    tee: true,
    portal: true,
    l2Token: true,
  });
  const owner = accounts[ownerAlias];

  if (!(await portal.isFrozen())) {
    throw new Error(`Portal ${portal.address} is not frozen; the frozen-notes path is only available after freeze.`);
  }

  // refundFrozenNotes resolves the freeze archive, which needs the witness-reference block (freeze
  // checkpoint end + 1). Right after the freeze the L2 tip can still sit at the freeze checkpoint, so
  // wait for the tip to reach that block + 2, self-driving filler blocks if needed.
  await driveUntilFreezeWitnessBlock(portal, node, wallet, paymentMethod);

  const resolveSpendMetadata = (nullified: { creationTxHash: Parameters<typeof buildSpendMetadataFor>[1] }) =>
    buildSpendMetadataFor(ownerAlias, nullified.creationTxHash);

  console.log(`Enumerating frozen-notes candidates for ${ownerAlias}...`);
  const candidates = await getFrozenNotesRefundCandidates(l2Token, owner.address);
  if (candidates.length === 0) {
    throw new Error(`${ownerAlias} has no spendable notes on ${l2Token.address.toString()}.`);
  }

  // Filter out notes already drained on L1 via a prior refundFrozenNotes.
  const liveFlags = await Promise.all(
    candidates.map(note => isFrozenNoteWithdrawn(portal, { contract: l2Token.address, note, resolveSpendMetadata })),
  );
  const live = candidates.filter((_, i) => !liveFlags[i]);
  if (live.length === 0) {
    throw new Error(`${ownerAlias}'s ${candidates.length} candidate note(s) have all been drained on L1 already.`);
  }
  if (live.length < candidates.length) {
    console.log(`  ${candidates.length - live.length} candidate note(s) already drained on L1; skipping them.`);
  }

  const notes = live.slice(0, MAX_FROZEN_NOTES_PER_REFUND);
  if (live.length > MAX_FROZEN_NOTES_PER_REFUND) {
    console.log(
      `  ${live.length} live notes available; spending the first ${MAX_FROZEN_NOTES_PER_REFUND} (the per-proof cap). Re-run to drain the rest.`,
    );
  }
  const amount = notes.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  console.log(`Escaping ${notes.length} note(s), total ${amount} → L1 ${l1Recipient.toString()}`);

  const { txHash } = await l1Ops.refundFrozenNotes(
    { portal, node, signer: teeSigner, contract: l2Token.address },
    { owner: owner.address, l1Recipient, notes, resolveSpendMetadata },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 refundFrozenNotes tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
