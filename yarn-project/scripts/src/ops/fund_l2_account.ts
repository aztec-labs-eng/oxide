import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { ALIAS_FEE_JUICE_BRIDGE_AMOUNT, ensureAccountFunded } from '@oxide/deploy-lib/fee_juice.js';
import { loadAliasAccount, setupContext } from '@oxide/deploy-lib/setup.js';

import { runAsScript } from '../lib/entrypoint.js';

/**
 * Top a local alias's L2 account back up with fee juice bridged from L1. Every L2 tx oxide sends is paid by its
 * sender, so an account that runs dry stops working. Nothing does this on its own: re-funding spends real L1
 * funds, so it stays a deliberate act.
 *
 *   ops:fund-l2-account --alias alice
 *       a `.accounts/` alias (a passkey test account). Reads AZTEC_NODE_URL / L1_PRIVATE_KEY from scripts/.env.
 *
 * A deployment's own accounts (the registrar and resolver operators) are not aliases; the deployer funds those:
 * `yarn deploy fund_l2_account <secret ARN> {initializerless|schnorr} <minimum> <amount>`.
 *
 * Idempotent and resumable: an account already at the minimum balance is left alone, and a crash between the L1
 * bridge and the L2 claim resumes from the persisted claim on the next run.
 */
export async function run(): Promise<void> {
  const alias = parseStringFlag(process.argv, 'alias');
  if (!alias) {
    throw new Error('usage: ops:fund-l2-account --alias <alias>');
  }
  const ctx = await setupContext({ l1: true });
  const account = await loadAliasAccount(alias, ctx.wallet);
  console.log(`Funding ${alias} → ${account.address.toString()}`);
  await ensureAccountFunded(alias, account, ctx, accountStore.claimStore(alias), {
    bridgeAmount: ALIAS_FEE_JUICE_BRIDGE_AMOUNT,
    topUp: true,
  });
}

runAsScript(import.meta.url, run);
