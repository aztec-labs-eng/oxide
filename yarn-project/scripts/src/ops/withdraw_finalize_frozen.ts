import { RollupContract } from '@aztec-labs/ethereum/contracts/rollup';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { encodePlainRelayerPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import { loadSelectedWithdrawal, parseWithdrawalSelection } from '../lib/recovered_withdrawal.js';

async function main() {
  const selection = parseWithdrawalSelection(process.argv.slice(2));
  const { node, info, l1Client, teeSigner, portal, l2Token, wallet, accounts } = await setupContext({
    aliases: selection.kind === 'wallet' ? [selection.ownerAlias] : [],
    tee: true,
    portal: true,
    l2Token: true,
  });
  const withdrawal = await loadSelectedWithdrawal(selection, {
    chain: node,
    portal,
    l2Token: l2Token.address,
    wallet,
    owner: selection.kind === 'wallet' ? accounts[selection.ownerAlias].address : undefined,
  });
  const initiationTxHash = withdrawal.txHash;
  const initiationTxHashStr = initiationTxHash.toString();
  const withdrawalIndex = withdrawal.withdrawalIndex;
  const relayerPayload = encodePlainRelayerPayload({
    tipRecipient: EthAddress.fromString(l1Client.account.address),
    withdrawalSubsidy: EthAddress.ZERO,
  });

  if (!(await portal.isFrozen())) {
    throw new Error(
      `Portal ${portal.address} is not frozen. Use ops:withdraw-finalize for the normal path, or freeze the portal first.`,
    );
  }

  const initiationReceipt = await node.getTxReceipt(initiationTxHash);
  if (initiationReceipt.blockNumber === undefined) {
    throw new Error(`Initiation tx ${initiationTxHashStr} has no blockNumber yet; was it mined?`);
  }

  // Verify the initiation block was included in the freeze epoch.
  const freezeCheckpoint = await portal.getFreezeCheckpointNumber();
  const freezeEpoch = await portal.getFreezeEpochNumber();
  const initiationBlock = await node.getBlock(initiationReceipt.blockNumber);
  if (!initiationBlock) {
    throw new Error(`Could not fetch initiation block ${initiationReceipt.blockNumber}`);
  }
  const rollup = new RollupContract(l1Client, info.l1ContractAddresses.rollupAddress.toString());
  const initiationEpoch = await rollup.getEpochNumberForCheckpoint(initiationBlock.checkpointNumber);
  if (BigInt(initiationEpoch) < BigInt(freezeEpoch)) {
    throw new Error(
      `Initiation block ${initiationReceipt.blockNumber} is in epoch ${initiationEpoch}, before the freeze epoch ${freezeEpoch}. ` +
        `Pre-freeze epochs have fixed roots — finalise them with ops:withdraw-finalize.`,
    );
  }
  if (BigInt(initiationEpoch) > BigInt(freezeEpoch)) {
    throw new Error(
      `Initiation block ${initiationReceipt.blockNumber} is in epoch ${initiationEpoch}, after the freeze epoch ${freezeEpoch}; that state was discarded at freeze.`,
    );
  }
  if (initiationBlock.checkpointNumber > freezeCheckpoint) {
    throw new Error(
      `Initiation block ${initiationReceipt.blockNumber} is in checkpoint ${initiationBlock.checkpointNumber}, past the freeze checkpoint ${freezeCheckpoint}. ` +
        `Frozen withdrawals can only finalise initiations that were proven before the freeze.`,
    );
  }

  console.log(`Submitting frozen Portal.withdraw on L1 (withdrawal index ${withdrawalIndex})...`);
  const { txHash } = await l1Ops.withdraw(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    { withdrawal, archiveRoot: await portal.getFreezeArchive(), relayerPayload },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 frozen withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
