import { EthAddress } from '@aztec/aztec.js/addresses';

import { buildProcessRefundFrozenNotesRequest } from '@oxide/oxide-client/atlatl/index.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { MAX_FROZEN_NOTES_PER_REFUND } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { parseStringFlag } from '../lib/aws_env.js';
import { emitRefundL1Operation } from '../lib/l1_operation_payload.js';
import { setupContext } from '../lib/setup.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { driveUntilFreezeWitnessBlock } from '../lib/wait_freeze_archive.js';

async function main() {
  const ownerAlias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const emitPath = parseStringFlag(process.argv, 'emit-l1-op');
  const processorTip = BigInt(parseStringFlag(process.argv, 'tip') ?? '0');
  if (!ownerAlias || !l1RecipientStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-frozen-notes <owner-alias> <l1-recipient> ' +
        '[--emit-l1-op <file>] [--tip <wei>]',
    );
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
  const refundableNotes = await getRefundableFrozenNotes(portal, l2Token, owner.address, resolveSpendMetadata);
  if (refundableNotes.length === 0) {
    throw new Error(`${ownerAlias} has no spendable notes on ${l2Token.address.toString()}`);
  }

  if (refundableNotes.length > MAX_FROZEN_NOTES_PER_REFUND) {
    console.log(
      `  ${refundableNotes.length} refundable notes available; spending the first ${MAX_FROZEN_NOTES_PER_REFUND} (the per-proof cap). Re-run to drain the rest.`,
    );
  }

  const notesToRefund = refundableNotes.slice(0, MAX_FROZEN_NOTES_PER_REFUND);

  const amount = notesToRefund.reduce((sum, n) => sum + n.amount.toBigInt(), 0n);
  console.log(`Refunding ${notesToRefund.length} note(s), total ${amount} → L1 ${l1Recipient.toString()}`);

  if (emitPath) {
    const request = await buildProcessRefundFrozenNotesRequest(
      { portal, node, signer: teeSigner, l2Token: l2Token.address },
      { l1Recipient, notesToRefund, processorTip, resolveSpendMetadata },
    );
    await emitRefundL1Operation(portal, emitPath, [request]);
    return;
  }

  const { txHash } = await l1Ops.refundFrozenNotes(
    { portal, node, signer: teeSigner, l2Token: l2Token.address },
    { l1Recipient, notesToRefund, resolveSpendMetadata },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 refundFrozenNotes tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
