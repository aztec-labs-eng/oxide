import { RollupContract } from '@aztec/ethereum/contracts/rollup';
import { EthAddress } from '@aztec/foundation/eth-address';
import { TxHash } from '@aztec/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { fetchPublishedWithdrawals } from '@oxide/oxide-client/published_withdrawal.js';
import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { encodePlainRelayerPayload, encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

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

  const { node, info, l1Client, teeSigner, portal, l2Token } = await setupContext({
    tee: true,
    portal: true,
    l2Token: true,
  });
  const { withdrawals } = await fetchPublishedWithdrawals(node, burnTxHash, l2Token.address);
  const withdrawal = withdrawals[withdrawalIndex];
  if (!withdrawal) {
    throw new Error(`withdrawal-index ${withdrawalIndex} is not published by tx ${burnTxHashStr}`);
  }
  const userPayload = encodePlainWithdrawalPayload({
    recipient: withdrawal.recipient,
    relayerTip: withdrawal.relayerTip,
    fpcBeneficiary: withdrawal.fpcBeneficiary,
    fpcCut: withdrawal.fpcCut,
  });
  if (!getUserPayloadHash(userPayload).equals(withdrawal.userPayloadHash)) {
    throw new Error(`withdrawal-index ${withdrawalIndex} has an invalid user payload hash`);
  }
  const relayerPayload = encodePlainRelayerPayload({
    tipRecipient: EthAddress.fromString(l1Client.account.address),
    withdrawalSubsidy: EthAddress.ZERO,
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

  console.log(`Submitting frozen Portal.withdraw on L1 (withdrawal index ${withdrawalIndex})...`);
  const { txHash } = await l1Ops.withdrawPublished(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    {
      txHash: burnTxHash,
      withdrawalIndex,
      archiveRoot: await portal.getFreezeArchive(),
      userPayload,
      relayerPayload,
    },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 frozen withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
