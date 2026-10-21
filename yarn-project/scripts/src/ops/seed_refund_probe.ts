import { Fr } from '@aztec-labs/aztec.js/fields';

import { load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as l1Ops from '@oxide/oxide-client/l1_operations.js';

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { erc20Abi } from 'viem';

const KINDS = ['frozen-deposit', 'unprocessed-deposit'];

/**
 * Seeds one deposit of the refund dry-run probe on the portal in `PORTAL_ADDRESS`. It deposits `<amount>` of the
 * portal token from `L1_PRIVATE_KEY` to `<alias>` and does not claim it on L2. It then adds the deposit to
 * `<account-file>`, the value of the probe account secret, and creates the file from `<alias>` if it is missing. It
 * writes the deposit as `pending` before it sends it, so that a crash does not lose the salt, and completes it after.
 * Make the `frozen-deposit` well before the freeze, and the `unprocessed-deposit` just before it. It needs
 * `AZTEC_NODE_URL`, and it refuses a frozen portal, an amount above `TX_AMOUNT_CAP`, a second deposit of `<kind>`, and a file of another alias.
 *
 * Usage: ops:seed-refund-probe <alias> <frozen-deposit|unprocessed-deposit> <amount> <account-file> [l1-recipient]
 */
async function main() {
  const [alias, kind, amountStr, file, l1Recipient] = process.argv.slice(2);
  if (!alias || !KINDS.includes(kind) || !amountStr || !file) {
    throw new Error(
      'Usage: ops:seed-refund-probe <alias> <frozen-deposit|unprocessed-deposit> <amount> <account-file> [l1-recipient]',
    );
  }
  if (!process.env.AZTEC_NODE_URL) {
    throw new Error('AZTEC_NODE_URL is required');
  }
  const amount = BigInt(amountStr);
  const stored = loadAccount(alias);
  const { l1Client, portal } = await setupContext({ portal: true });
  const token = (await portal.getUnderlying()).toString();
  const account = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : {
        secret: stored.secret.toString(),
        salt: stored.salt.toString(),
        l1Recipient: l1Recipient ?? l1Client.account.address,
        deposits: [],
      };
  account.deposits ??= [];
  if (!Fr.fromHexString(account.secret).equals(stored.secret) || !Fr.fromHexString(account.salt).equals(stored.salt)) {
    throw new Error(`The secret and salt in ${file} are not those of the alias ${alias}`);
  }

  console.log(`Funder ${l1Client.account.address} on chain ${await l1Client.getChainId()}: ${amount} of ${token}`);
  if (await portal.isFrozen()) {
    throw new Error(`Portal ${portal.address} is frozen`);
  }
  const cap = await portal.getTxAmountCap();
  if (amount > cap) {
    throw new Error(`The amount ${amount} is above the portal TX_AMOUNT_CAP ${cap}`);
  }
  const portalAddress = portal.address.toString().toLowerCase();
  const existing = account.deposits.find(
    (d: { portal: string; kind: string }) => d.portal.toLowerCase() === portalAddress && d.kind === kind,
  );
  if (existing?.pending) {
    throw new Error(
      `${file} has a pending ${kind} for portal ${portal.address}. Find its Deposit event and complete the entry, or remove it if the deposit did not occur`,
    );
  }
  if (existing) {
    throw new Error(`${file} already has a ${kind} for portal ${portal.address}`);
  }

  console.log(`Approving ${amount} of ${token} for portal ${portal.address}`);
  await l1Client.waitForTransactionReceipt({
    hash: await l1Client.writeContract({
      address: token,
      abi: erc20Abi,
      functionName: 'approve',
      args: [portal.address.toString(), amount],
    }),
  });
  const sharedSecretSalt = Fr.random();
  const entry: Record<string, unknown> = {
    portal: portal.address.toString(),
    kind,
    amount: amount.toString(),
    sharedSecretSalt: sharedSecretSalt.toString(),
    pending: true,
  };
  account.deposits.push(entry);
  writeFileSync(file, JSON.stringify(account, null, 2) + '\n', { mode: 0o600 });
  console.log(`Added a pending ${kind} with sharedSecretSalt ${sharedSecretSalt} to ${file}`);
  const { event, txHash } = await l1Ops.deposit(
    portal,
    { recipient: stored.address, amount, sharedSecretSalt },
    { waitForReceipt: true },
  );
  if (!event) {
    throw new Error(`No Deposit event in ${txHash}`);
  }
  console.log(`Deposit ${txHash}: leaf ${event.leafIndex}`);

  delete entry.pending;
  Object.assign(entry, {
    amount: event.amount.toString(),
    messageKey: event.messageKey.toString(),
    messageLeafIndex: event.leafIndex.toString(),
  });
  writeFileSync(file, JSON.stringify(account, null, 2) + '\n', { mode: 0o600 });
  console.log(`Completed the ${kind} in ${file}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
