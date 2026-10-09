import { waitForProven } from '@aztec-labs/aztec.js/contracts';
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

  const initiationReceipt = await node.getTxReceipt(initiationTxHash);
  if (initiationReceipt.blockNumber === undefined) {
    throw new Error(`Initiation tx ${initiationTxHashStr} has no blockNumber yet; was it mined?`);
  }

  const initiationBlock = await node.getBlock(initiationReceipt.blockNumber);
  if (!initiationBlock) {
    throw new Error(`Could not fetch initiation block ${initiationReceipt.blockNumber}`);
  }
  const initiationCheckpoint = initiationBlock.checkpointNumber;

  console.log(
    `Waiting for initiation tx ${initiationTxHashStr} to be proven on L1 (checkpoint ${initiationCheckpoint})...`,
  );
  await waitForProven(node, initiationReceipt, { provenTimeout: 60 * 60 });

  console.log(`Resolving archive for the initiation checkpoint ${initiationCheckpoint}...`);
  const rollup = new RollupContract(l1Client, info.l1ContractAddresses.rollupAddress.toString());
  const archiveRoot = await rollup.archiveAt(initiationCheckpoint);
  if (archiveRoot.isZero()) {
    throw new Error(`Archive for checkpoint ${initiationCheckpoint} not yet committed on L1`);
  }

  console.log(`Submitting Portal.withdraw on L1 (withdrawal index ${withdrawalIndex})...`);
  const { txHash } = await l1Ops.withdraw(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    { withdrawal, archiveRoot, relayerPayload },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
