import { TxHash } from '@aztec/stdlib/tx';

import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { setupContext } from '../lib/setup.js';

async function main() {
  const burnTxHashStr = process.argv[2];
  const exitIndexStr = process.argv[3];
  if (!burnTxHashStr || exitIndexStr === undefined) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-pending-message <burn-tx-hash> <exit-index>\n' +
        '  <exit-index> selects which `publish_withdrawal` entry to finalize on a burn tx that ' +
        'emitted multiple withdrawals. Use 0 for the only/first exit.',
    );
  }
  const burnTxHash = TxHash.fromString(burnTxHashStr);
  const exitIndex = Number.parseInt(exitIndexStr, 10);
  if (!Number.isInteger(exitIndex) || exitIndex < 0) {
    throw new Error(`exit-index must be a non-negative integer, got: ${exitIndexStr}`);
  }

  const { node, teeSigner, portal, l2Token } = await setupContext({ tee: true, portal: true, l2Token: true });

  if (!(await portal.isFrozen())) {
    throw new Error(
      `Portal ${portal.address} is not frozen. Use ops:withdraw-finalize for the normal path, or freeze the portal first.`,
    );
  }

  const burnReceipt = await node.getTxReceipt(burnTxHash);
  if (burnReceipt.blockNumber === undefined) {
    throw new Error(`Burn tx ${burnTxHashStr} has no blockNumber yet; was it mined?`);
  }

  // Verify the burn block was included in the freeze archive (i.e. burn happened before freeze).
  // If not, the membership witness against the freeze archive will not include this burn.
  const freezeCheckpoint = await portal.getFreezeCheckpointNumber();
  const burnBlock = await node.getBlock(burnReceipt.blockNumber);
  if (!burnBlock) {
    throw new Error(`Could not fetch burn block ${burnReceipt.blockNumber}`);
  }
  if (burnBlock.checkpointNumber > freezeCheckpoint) {
    throw new Error(
      `Burn block ${burnReceipt.blockNumber} is in checkpoint ${burnBlock.checkpointNumber}, but the portal was frozen at checkpoint ${freezeCheckpoint}. ` +
        `Frozen withdrawals can only finalise burns that were proven before the freeze.`,
    );
  }

  console.log(`Submitting portal.withdrawPendingMessage on L1 (exit index ${exitIndex})...`);
  const { txHash } = await l1Ops.withdrawPublishedPendingMessage(
    { portal, node, signer: teeSigner, contract: l2Token.address },
    { txHash: burnTxHash, exitIndex },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 withdrawPendingMessage tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
