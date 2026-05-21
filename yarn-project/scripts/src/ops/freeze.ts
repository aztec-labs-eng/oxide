import { setupContext } from '../lib/setup.js';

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

  const root = await portal.getFreezeArchive();
  const checkpoint = await portal.getFreezeCheckpointNumber();
  console.log(`Portal frozen at checkpoint ${checkpoint} with archive ${root.toString()}.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
