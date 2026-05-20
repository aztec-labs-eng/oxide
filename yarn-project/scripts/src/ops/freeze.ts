import { setupContext } from '../lib/setup.js';

async function main() {
  const { portal } = await setupContext({ portal: true });

  if (await portal.isFrozen()) {
    const root = await portal.getFreezeArchive();
    const checkpoint = await portal.getFreezeCheckpointNumber();
    console.log(`Portal ${portal.address} is already frozen at checkpoint ${checkpoint} (archive ${root.toString()}).`);
    return;
  }

  // The freezer supplies the L2 block number of the last block in the proven checkpoint;
  // `withdrawUnprocessedMessage` later uses this to pin the Noir circuit's anchor block.
  // Override via env var when the autodetected value is wrong.
  const provenBlockNumberEnv = process.env.OXIDE_FREEZE_PROVEN_BLOCK_NUMBER;
  if (!provenBlockNumberEnv) {
    throw new Error(
      'OXIDE_FREEZE_PROVEN_BLOCK_NUMBER env var is required. Set it to the L2 block number of the last block in the rollup\'s proven freeze checkpoint, or `0` to disable the unprocessed-message escape door.',
    );
  }
  const provenBlockNumber = BigInt(provenBlockNumberEnv);

  console.log(`Freezing portal ${portal.address} with provenBlockNumber=${provenBlockNumber}...`);
  const { txHash, receipt } = await portal.freeze(provenBlockNumber, { waitForReceipt: true });
  console.log(`  freeze tx: ${txHash} (block ${receipt!.blockNumber})`);

  const root = await portal.getFreezeArchive();
  const checkpoint = await portal.getFreezeCheckpointNumber();
  console.log(`Portal frozen at checkpoint ${checkpoint} with archive ${root.toString()}.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
