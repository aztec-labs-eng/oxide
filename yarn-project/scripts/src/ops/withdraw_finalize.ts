import { waitForProven } from '@aztec/aztec.js/contracts';
import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { encodePlainRelayerPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

async function main() {
  const burnTxHashStr = process.argv[2];
  const withdrawalIndexStr = process.argv[3];
  const userPayloadHex = process.argv[4];
  if (!burnTxHashStr || withdrawalIndexStr === undefined || !userPayloadHex) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-finalize <burn-tx-hash> <withdrawal-index> <user-payload>\n' +
        '  <withdrawal-index> selects which `publish_withdrawal` entry to finalize on a burn tx that ' +
        'emitted multiple withdrawals. Use 0 for the only/first withdrawal.',
    );
  }
  const burnTxHash = TxHash.fromString(burnTxHashStr);
  const userPayload = parsePayload(userPayloadHex);
  const withdrawalIndex = Number.parseInt(withdrawalIndexStr, 10);
  if (!Number.isInteger(withdrawalIndex) || withdrawalIndex < 0) {
    throw new Error(`withdrawal-index must be a non-negative integer, got: ${withdrawalIndexStr}`);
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

  console.log(`Submitting portal.withdraw on L1 (withdrawal index ${withdrawalIndex})...`);
  const { txHash } = await l1Ops.withdrawPublished(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    {
      txHash: burnTxHash,
      archiveRoot,
      withdrawalIndex,
      userPayload,
      relayerPayload: encodePlainRelayerPayload({
        tipRecipient: EthAddress.fromString(l1Client.account.address),
        subsidyManager: EthAddress.ZERO,
      }),
    },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 withdraw tx: ${txHash}`);
}

function parsePayload(value: string): Buffer {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) {
    throw new Error('user-payload must be a non-empty, even-length hex string.');
  }
  return Buffer.from(value.slice(2), 'hex');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
