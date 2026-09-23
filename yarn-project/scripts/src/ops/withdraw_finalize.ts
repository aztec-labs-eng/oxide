import { waitForProven } from '@aztec/aztec.js/contracts';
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
      'Usage: yarn workspace @oxide/scripts ops:withdraw-finalize <burn-tx-hash> <withdrawal-index>\n' +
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

  console.log(`Submitting Portal.withdraw on L1 (withdrawal index ${withdrawalIndex})...`);
  const { txHash } = await l1Ops.withdrawPublished(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    { txHash: burnTxHash, archiveRoot, withdrawalIndex, userPayload, relayerPayload },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
