import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { TxHash } from '@aztec/stdlib/tx';

import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { setupContext } from '../lib/setup.js';
import { driveUntilFreezeWitnessBlock } from '../lib/wait_freeze_archive.js';

async function main() {
  const burnTxHashStr = process.argv[2];
  const withdrawalIndexStr = process.argv[3];
  if (!burnTxHashStr || withdrawalIndexStr === undefined) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-pending-message <burn-tx-hash> <withdrawal-index>\n' +
        '  <withdrawal-index> selects which `publish_withdrawal` entry to finalize on a burn tx that ' +
        'emitted multiple withdrawals. Use 0 for the only/first withdrawal.',
    );
  }
  const burnTxHash = TxHash.fromString(burnTxHashStr);
  const withdrawalIndex = Number.parseInt(withdrawalIndexStr, 10);
  if (!Number.isInteger(withdrawalIndex) || withdrawalIndex < 0) {
    throw new Error(`withdrawal-index must be a non-negative integer, got: ${withdrawalIndexStr}`);
  }

  const { node, info, wallet, paymentMethod, l1Client, teeSigner, portal, l2Token } = await setupContext({
    tee: true,
    portal: true,
    l2Token: true,
  });

  if (!(await portal.isFrozen())) {
    throw new Error(
      `Portal ${portal.address} is not frozen. Use ops:withdraw-finalize for the normal path, or freeze the portal first.`,
    );
  }

  const burnReceipt = await node.getTxReceipt(burnTxHash);
  if (burnReceipt.blockNumber === undefined) {
    throw new Error(`Burn tx ${burnTxHashStr} has no blockNumber yet; was it mined?`);
  }

  // Verify the burn block was included in the freeze epoch.
  const freezeCheckpoint = await portal.getFreezeCheckpointNumber();
  const freezeEpoch = await portal.getFreezeEpochNumber();
  const burnBlock = await node.getBlock(burnReceipt.blockNumber);
  if (!burnBlock) {
    throw new Error(`Could not fetch burn block ${burnReceipt.blockNumber}`);
  }
  const rollup = new RollupContract(l1Client, info.l1ContractAddresses.rollupAddress.toString());
  const burnEpoch = await rollup.getEpochNumberForCheckpoint(burnBlock.checkpointNumber);
  if (BigInt(burnEpoch) < BigInt(freezeEpoch)) {
    throw new Error(
      `Burn block ${burnReceipt.blockNumber} is in epoch ${burnEpoch}, before the freeze epoch ${freezeEpoch}. ` +
        `Pre-freeze epochs have fixed roots — finalise them with ops:withdraw-finalize.`,
    );
  }
  if (BigInt(burnEpoch) > BigInt(freezeEpoch)) {
    throw new Error(
      `Burn block ${burnReceipt.blockNumber} is in epoch ${burnEpoch}, after the freeze epoch ${freezeEpoch}; that state was discarded at freeze.`,
    );
  }
  if (burnBlock.checkpointNumber > freezeCheckpoint) {
    throw new Error(
      `Burn block ${burnReceipt.blockNumber} is in checkpoint ${burnBlock.checkpointNumber}, past the freeze checkpoint ${freezeCheckpoint}. ` +
        `Frozen withdrawals can only finalise burns that were proven before the freeze.`,
    );
  }

  // refundPublishedWithdrawal resolves the freeze archive, which needs the witness-reference block
  // (freeze checkpoint end + 1). Right after the freeze the L2 tip can still sit at the freeze
  // checkpoint, so wait for the tip to reach that block + 2, self-driving filler blocks if needed.
  await driveUntilFreezeWitnessBlock(portal, node, wallet, paymentMethod);

  console.log(`Submitting portal.refundWithdrawal on L1 (withdrawal index ${withdrawalIndex})...`);
  const { txHash } = await l1Ops.refundPublishedWithdrawal(
    { portal, node, signer: teeSigner, l2Token: l2Token.address },
    { txHash: burnTxHash, withdrawalIndex },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 refundWithdrawal tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
