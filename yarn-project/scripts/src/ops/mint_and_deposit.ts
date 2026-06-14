import { OxideTestERC20Abi } from '@oxide/l1-contracts';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';
import * as l2Ops from '@oxide/oxide-client/l2_operations.js';

import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';
import { driveUntilL1ToL2Ready } from '../lib/wait_l1_to_l2.js';

async function main() {
  const alias = process.argv[2];
  const amountStr = process.argv[3];
  if (!alias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:mint-and-deposit <alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const { node, wallet, paymentMethod, accounts, teeSigner, l1Client, portal, l2Token } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
  });
  // The drive targets only this deposit's own message and stops the moment it ripens (see
  // driveUntilL1ToL2Ready), so it never advances the chain past an unrelated pending inbox leaf.
  const account = accounts[alias];
  const tokenAddr = env.tokenAddress();

  // ── Stage 1: L1 mint + approve + deposit ─────────────────────────────
  console.log(`Minting ${amount} TST to ${l1Client.account.address}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: tokenAddr,
      abi: OxideTestERC20Abi,
      functionName: 'mint',
      args: [l1Client.account.address, amount],
    }),
  });

  console.log(`Approving portal ${portal.address}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: tokenAddr,
      abi: OxideTestERC20Abi,
      functionName: 'approve',
      args: [portal.address.toString(), amount],
    }),
  });

  console.log(`Depositing ${amount} on L1 to ${account.address}`);
  const {
    receipt: depositReceipt,
    txHash: depositTxHash,
    messageSecret,
    event: depositEvent,
  } = await l1Ops.deposit(portal, { recipient: account.address, amount }, { waitForReceipt: true });
  console.log(`  deposit tx: ${depositTxHash} (block ${depositReceipt!.blockNumber})`);

  if (!depositEvent) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  const { leafIndex: messageLeafIndex, messageKey } = depositEvent;
  console.log(`  Deposit event: leafIndex=${messageLeafIndex} messageKey=${messageKey.toString()}`);

  // ── Stage 2: wait for L1→L2 message to be consumable on L2 ───────────
  console.log('Waiting for L1→L2 message to become consumable (self-driving filler blocks)...');
  await driveUntilL1ToL2Ready(node, wallet, paymentMethod, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ── Stage 3: L2 claim ────────────────────────────────────────────────
  console.log('Claiming on L2 (sponsored fee, real proof)...');

  const { receipt } = await l2Ops.submit({ wallet, node, paymentMethod }, account.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [
      {
        kind: 'claim',
        recipient: account.address,
        amount,
        messageSecret,
        messageLeafIndex,
        messageKey,
      },
    ],
    // claim-only batch has no nullifications to resolve.
  });
  console.log(`  claim tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  console.log(`Done. ${alias} now holds ${amount} on L2.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
