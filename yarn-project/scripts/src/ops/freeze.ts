import { setupContext } from '@oxide/deploy-lib/setup.js';

import { retryUntilConsistent } from '../lib/poll_consistency.js';

async function main() {
  const { portal } = await setupContext({ portal: true });

  if (await portal.isFrozen()) {
    const root = await portal.getFreezeArchive();
    const checkpoint = await portal.getFreezeCheckpointNumber();
    console.log(`Portal ${portal.address} is already frozen at checkpoint ${checkpoint} (archive ${root.toString()}).`);
    return;
  }

  console.log(`Freezing portal ${portal.address}...`);
  const { txHash, receipt } = await portal.freeze({ waitForReceipt: true });
  console.log(`  freeze tx: ${txHash} (block ${receipt!.blockNumber})`);

  const { root, checkpoint } = await retryUntilConsistent(async () => {
    if (!(await portal.isFrozen())) {
      throw new Error('portal freeze not yet visible on the read node');
    }
    return { root: await portal.getFreezeArchive(), checkpoint: await portal.getFreezeCheckpointNumber() };
  });
  console.log(`Portal frozen at checkpoint ${checkpoint} with archive ${root.toString()}.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
