import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';

import { type StoredDeposit, loadDeposits, saveDeposits } from '@oxide/deploy-lib/account_store.js';
import type { ScriptContext } from '@oxide/deploy-lib/setup.js';

/**
 * Store `deposit` in the PXE of `ctx` as a spendable deposit of `recipient`. Fails if the deposit is spent, if the PXE
 * already stores it, or if its L1 -> L2 message is not in the L2 state yet.
 */
export async function storeDeposit(ctx: ScriptContext, recipient: AztecAddress, deposit: StoredDeposit): Promise<void> {
  await ctx.l2Token.methods
    .store_deposit(
      new Fr(BigInt(deposit.messageLeafIndex)),
      BigInt(deposit.amount),
      recipient,
      Fr.fromHexString(deposit.sharedSecretSalt),
    )
    .simulate({ from: recipient });
}

/**
 * Store the deposits that `ops:store-deposit` recorded for `alias` in the PXE of `ctx`. Each script starts with a new
 * PXE, so a script that reads or spends the alias's balance must do this first. A spent deposit is no longer part of
 * the balance, so the record forgets it.
 */
export async function storeRecordedDeposits(ctx: ScriptContext, alias: string): Promise<void> {
  const recorded = loadDeposits(alias);
  const recipient = ctx.accounts[alias].address;
  const unspent: StoredDeposit[] = [];
  for (const deposit of recorded) {
    try {
      await storeDeposit(ctx, recipient, deposit);
      unspent.push(deposit);
    } catch (err) {
      if (!(err instanceof Error && err.message.includes('deposit already spent'))) {
        throw err;
      }
      console.log(
        `  ${alias}: the deposit at inbox leaf ${deposit.messageLeafIndex} is spent, so the record drops it.`,
      );
    }
  }
  if (unspent.length !== recorded.length) {
    saveDeposits(alias, unspent);
  }
  if (unspent.length > 0) {
    console.log(`  ${alias}: stored ${unspent.length} recorded deposit(s) in the PXE.`);
  }
}
