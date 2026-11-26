import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady, waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';

import { type StoredDeposit, loadDeposits, saveDeposits } from '@oxide/deploy-lib/account_store.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';

import { readFileSync } from 'node:fs';

import { storeDeposit } from '../lib/stored_deposits.js';

const MESSAGE_TIMEOUT_SECONDS = 15 * 60;

/**
 * Store on L2 a deposit that `ops:deposit-only` made, so that its recipient can spend it. The script waits until the
 * deposit's L1 -> L2 message is in the L2 state, stores the deposit with the L2 token's `store_deposit`, and records
 * it in the alias's account file. `store_deposit` is a utility function: it runs in the PXE and sends no transaction.
 * Each script starts with a new PXE, so `ops:balance-of`, `ops:transfer` and `ops:withdraw-initiate` store the
 * recorded deposits again before they read or spend the balance.
 *
 * Usage: ops:store-deposit <alias> <deposit-file>
 */
async function main() {
  const alias = process.argv[2];
  const depositFile = process.argv[3];
  if (!alias || !depositFile) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:store-deposit <alias> <deposit-file>');
  }
  const file = JSON.parse(readFileSync(depositFile, 'utf8'));
  const deposit: StoredDeposit = {
    amount: BigInt(file.amount).toString(),
    sharedSecretSalt: Fr.fromHexString(file.sharedSecretSalt).toString(),
    messageLeafIndex: BigInt(file.messageLeafIndex).toString(),
    messageKey: Fr.fromHexString(file.messageKey).toString(),
  };

  const ctx = await setupContext({ aliases: [alias], l2Token: true });
  const recipient = ctx.accounts[alias].address;
  if (!AztecAddress.fromStringUnsafe(file.recipient).equals(recipient)) {
    throw new Error(
      `The deposit in ${depositFile} is to ${file.recipient}, not to ${alias} (${recipient.toString()}).`,
    );
  }

  const messageKey = Fr.fromHexString(deposit.messageKey);
  if (!(await isL1ToL2MessageReady(ctx.node, messageKey))) {
    console.log(
      `Waiting for the L1 -> L2 message of the deposit (inbox leaf ${deposit.messageLeafIndex}) to reach L2. ` +
        `This can take a few minutes; the script waits up to ${MESSAGE_TIMEOUT_SECONDS / 60} minutes.`,
    );
    await waitForL1ToL2MessageReady(ctx.node, messageKey, { timeoutSeconds: MESSAGE_TIMEOUT_SECONDS });
  }

  await storeDeposit(ctx, recipient, deposit);
  const others = loadDeposits(alias).filter(stored => stored.messageLeafIndex !== deposit.messageLeafIndex);
  saveDeposits(alias, [...others, deposit]);
  console.log(`Stored the deposit of ${deposit.amount} at inbox leaf ${deposit.messageLeafIndex} for ${alias}.`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
