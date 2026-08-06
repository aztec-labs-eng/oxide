import { exists as accountExists } from '@oxide/deploy-lib/account_store.js';
import { getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';

/**
 * Create (or repair) a local alias account and bridge it enough fee juice to pay for its own txs.
 *
 * `getOrCreateAccount` handles both halves: a persisted keypair does not imply the account contract
 * is live on the rollup the node currently serves — a clean-room run rebuilds the rollup while
 * `.accounts/` survives, so the constructor that emits the Schnorr signing-key note never ran on the
 * fresh chain and acting as the alias later fails private execution with `Failed to get a note`.
 * `L1_PRIVATE_KEY` must hold the L1 fee asset; the bridge takes a few minutes to ripen.
 */
async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts deploy:create-l2-account <alias>');
  }
  const existed = accountExists(alias);

  const ctx = await setupContext({ l1: true });
  await getOrCreateAccount(alias, ctx);
  console.log(
    existed
      ? `Alias '${alias}' is deployed and funded.`
      : `Saved alias '${alias}' to yarn-project/.accounts/${alias}.json`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
