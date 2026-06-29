import { Fr } from '@aztec/aztec.js/fields';

import { OxideTestERC20Abi } from '@oxide/l1-contracts';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { writeFileSync } from 'node:fs';

import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';

/**
 * Deposit on L1 WITHOUT claiming on L2 — the residual-creation tool for the two deposit-side refund
 * categories. It mints, approves, and deposits, then records the deposit details to a JSON file so a
 * later refund (unprocessed-deposit or frozen-deposit) can reconstruct the message and authorize the
 * recovery.
 *
 * Whether the residual is an "unprocessed" deposit (message never pulled into L2) or a "frozen" deposit
 * (message absorbed into L2 state but never claimed) depends only on whether L2 blocks advance past the
 * inbox leaf before the freeze — that is a matter of timing/driving, not of this script.
 *
 * Usage: ops:deposit-only <recipient-alias> <amount> <out-file>
 */
async function main() {
  const alias = process.argv[2];
  const amountStr = process.argv[3];
  const outFile = process.argv[4];
  if (!alias || !amountStr || !outFile) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:deposit-only <recipient-alias> <amount> <out-file>');
  }
  const amount = BigInt(amountStr);

  const { accounts, l1Client, portal } = await setupContext({
    aliases: [alias],
    portal: true,
  });
  const account = accounts[alias];
  const tokenAddr = env.tokenAddress();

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

  console.log(`Depositing ${amount} on L1 to ${account.address} (no L2 claim)`);
  const messageSecret = Fr.random();
  writeFileSync(`${outFile}.secret`, messageSecret.toString());
  const {
    receipt: depositReceipt,
    txHash: depositTxHash,
    event: depositEvent,
  } = await l1Ops.deposit(portal, { recipient: account.address, amount, messageSecret }, { waitForReceipt: true });
  console.log(`  deposit tx: ${depositTxHash} (block ${depositReceipt!.blockNumber})`);

  if (!depositEvent) {
    throw new Error('Could not locate Deposit event in L1 receipt.');
  }
  const { leafIndex: messageLeafIndex, messageKey } = depositEvent;

  const record = {
    alias,
    recipient: account.address.toString(),
    amount: amount.toString(),
    messageSecret: messageSecret.toString(),
    messageLeafIndex: messageLeafIndex.toString(),
    messageKey: messageKey.toString(),
    depositTxHash: depositTxHash.toString(),
    depositL1Block: depositReceipt!.blockNumber.toString(),
  };
  writeFileSync(outFile, JSON.stringify(record, null, 2));
  console.log(`Recorded deposit residual to ${outFile}:`);
  console.log(`  leafIndex=${messageLeafIndex} messageKey=${messageKey.toString()}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
