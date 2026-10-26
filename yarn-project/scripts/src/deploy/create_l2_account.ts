import { Fr } from '@aztec-labs/aztec.js/fields';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { loadAliasAccount, setupContext } from '@oxide/deploy-lib/setup.js';

import { ensureAccountDeployedSponsored } from '../ops/sponsored_fpc.js';

/**
 * Create (or load) a local alias account. Aliases are passkey test accounts (see
 * `noir-projects/passkey_test_account_contract`): the passkey derives from the stored secret and the address commits
 * to it, so the refund ops can authorize refunds for the alias. The account is initializerless, so no deployment tx
 * runs; the wallet registers the instance and stores the passkey in its PXE when it loads the alias.
 */
async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts deploy:create-l2-account <alias>');
  }
  const existed = accountStore.exists(alias);

  const ctx = await setupContext({});
  let account;
  if (existed) {
    account = await loadAliasAccount(alias, ctx.wallet);
  } else {
    const secret = Fr.random();
    const salt = Fr.random();
    account = await ctx.wallet.createPasskeyTestAccount(secret, salt);
    accountStore.save(alias, secret, salt, account.address);
    console.log(`  generated ${alias} → ${account.address.toString()}`);
  }
  await ensureAccountDeployedSponsored(alias, account, ctx.wallet, ctx.node);
  console.log(
    existed ? `Alias '${alias}' is deployed.` : `Saved alias '${alias}' to yarn-project/.accounts/${alias}.json`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
