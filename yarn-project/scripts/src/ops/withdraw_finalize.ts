import { waitForProven } from '@aztec-labs/aztec.js/contracts';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import { encodeExecutorRelayerPayload } from '@oxide/oxide-lib/executor.js';

import { loadSelectedWithdrawal, parseWithdrawalSelection } from '../lib/withdrawal_selection.js';

async function main() {
  const selection = parseWithdrawalSelection(process.argv.slice(2));
  const { node, l1Client, teeSigner, portal, l2Token, wallet, accounts } = await setupContext({
    aliases: selection.kind === 'recoveryData' ? [selection.ownerAlias] : [],
    tee: true,
    portal: true,
    l2Token: true,
  });
  const withdrawal = await loadSelectedWithdrawal(selection, { chain: node, portal, wallet, accounts });
  const initiationTxHash = withdrawal.txHash;
  const relayerPayload = encodeExecutorRelayerPayload({
    tipRecipient: EthAddress.fromString(l1Client.account.address),
  });

  const initiationReceipt = await node.getTxReceipt(initiationTxHash);
  if (initiationReceipt.blockNumber === undefined) {
    throw new Error(`Initiation tx ${initiationTxHash} has no blockNumber yet; was it mined?`);
  }

  const initiationBlock = await node.getBlock(initiationReceipt.blockNumber);
  if (!initiationBlock) {
    throw new Error(`Could not fetch initiation block ${initiationReceipt.blockNumber}`);
  }
  const initiationCheckpoint = initiationBlock.checkpointNumber;

  console.log(
    `Waiting for initiation tx ${initiationTxHash} to be proven on L1 (checkpoint ${initiationCheckpoint})...`,
  );
  await waitForProven(node, initiationReceipt, { provenTimeout: 60 * 60 });

  // `withdraw` anchors at the freeze archive on a frozen portal, else at the initiation checkpoint.
  console.log('Submitting Portal.withdraw on L1...');
  const { txHash } = await l1Ops.withdraw(
    { portal, chain: node, signer: teeSigner, l2Token: l2Token.address },
    { withdrawal, relayerPayload },
    { waitForReceipt: true },
  );
  console.log(`Done. L1 withdraw tx: ${txHash}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
