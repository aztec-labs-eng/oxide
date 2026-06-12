import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';

import { OxideTestERC20Abi } from '@oxide/l1-contracts';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';

async function main() {
  const alias = process.argv[2];
  const amountStr = process.argv[3];
  if (!alias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:mint-and-deposit <alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const { node, accounts, l1Client, portal, l2Token } = await setupContext({
    aliases: [alias],
    tee: true,
    portal: true,
    l2Token: true,
  });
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
  console.log('Waiting for L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(node, messageKey, { timeoutSeconds: 30 * 60 });
  console.log('  ready.');

  // ── Stage 3: record the deposit in the PXE ───────────────────────────
  // No L2 tx: the deposit is stored as an unclaimed deposit (it already counts toward the
  // account's balance) and the first spend that needs its value claims it lazily.
  console.log('Storing the deposit as an unclaimed deposit in the PXE...');
  await l2Token.methods
    // eslint-disable-next-line camelcase
    .store_unclaimed_deposit(messageLeafIndex, amount, account.address, { message_secret: messageSecret })
    .simulate({ from: account.address });

  const { result: balance } = await l2Token.methods
    .balance_of_private(account.address)
    .simulate({ from: account.address });
  console.log(`Done. ${alias} now holds ${balance} on L2 (notes + unclaimed deposits).`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
