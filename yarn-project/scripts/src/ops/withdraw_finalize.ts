import { waitForProven } from '@aztec/aztec.js/contracts';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { TxHash } from '@aztec/stdlib/tx';

import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { setupContext } from '../lib/setup.js';

async function main() {
  const burnTxHashStr = process.argv[2];
  const exitIndexStr = process.argv[3];
  if (!burnTxHashStr || exitIndexStr === undefined) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-finalize <burn-tx-hash> <exit-index>\n' +
        '  <exit-index> selects which `publish_withdrawal` entry to finalize on a burn tx that ' +
        'emitted multiple withdrawals. Use 0 for the only/first exit.',
    );
  }
  const burnTxHash = TxHash.fromString(burnTxHashStr);
  const exitIndex = Number.parseInt(exitIndexStr, 10);
  if (!Number.isInteger(exitIndex) || exitIndex < 0) {
    throw new Error(`exit-index must be a non-negative integer, got: ${exitIndexStr}`);
  }

  const { node, info, l1Client, teeSigner, portal, l2Token } = await setupContext({
    tee: true,
    portal: true,
    l2Token: true,
  });

  const burnReceipt = await node.getTxReceipt(burnTxHash);
  if (burnReceipt.blockNumber === undefined) {
    throw new Error(`Burn tx ${burnTxHashStr} has no blockNumber yet; was it mined?`);
  }

  const burnBlock = await node.getBlock(burnReceipt.blockNumber);
  if (!burnBlock) {
    throw new Error(`Could not fetch burn block ${burnReceipt.blockNumber}`);
  }
  const burnCheckpoint = burnBlock.checkpointNumber;

  console.log(`Waiting for burn tx ${burnTxHashStr} to be proven on L1 (checkpoint ${burnCheckpoint})...`);
  await waitForProven(node, burnReceipt, { provenTimeout: 60 * 60 });

  console.log(`Resolving archive for the burn checkpoint ${burnCheckpoint}...`);
  const rollup = new RollupContract(l1Client, info.l1ContractAddresses.rollupAddress.toString());
  const archiveRoot = await rollup.archiveAt(burnCheckpoint);
  if (archiveRoot.isZero()) {
    throw new Error(`Archive for checkpoint ${burnCheckpoint} not yet committed on L1`);
  }

  console.log(`Submitting portal.withdraw on L1 (exit index ${exitIndex})...`);
  const { txHash } = await l1Ops.withdrawPublished(
    { portal, node, signer: teeSigner, contract: l2Token.address },
    { txHash: burnTxHash, archiveRoot, exitIndex },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
