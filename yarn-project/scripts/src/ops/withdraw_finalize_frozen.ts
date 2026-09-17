import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { TxHash } from '@aztec/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { WithdrawalRecordSchema } from '@oxide/oxide-lib/types.js';

import { readFileSync } from 'node:fs';

async function main() {
  const burnTxHashStr = process.argv[2];
  const recordFile = process.argv[3];
  if (!burnTxHashStr || !recordFile) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-pending-message <burn-tx-hash> <record.json>\n' +
        '  <record.json> is the withdrawal record the burn emitted: its recipient, amounts, randomness and TEE ' +
        'signature. `ops:withdraw-initiate` writes one per withdrawal.',
    );
  }
  const burnTxHash = TxHash.fromString(burnTxHashStr);
  const withdrawal = WithdrawalRecordSchema.parse(JSON.parse(readFileSync(recordFile, 'utf8')));

  const { node, info, l1Client, teeSigner, portal, l2Token } = await setupContext({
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

  console.log(`Submitting frozen portal.withdraw on L1 for ${withdrawal.amount} to ${withdrawal.l1Recipient}...`);
  const { txHash } = await l1Ops.withdrawRecord(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    { txHash: burnTxHash, withdrawal, archiveRoot: await portal.getFreezeArchive() },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 frozen withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
