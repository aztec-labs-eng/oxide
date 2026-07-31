import { exists as accountExists, load as loadAccount } from '@oxide/deploy-lib/account_store.js';
import { ensureAccountDeployed, getOrCreateAccount, setupContext } from '@oxide/deploy-lib/setup.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts deploy:create-l2-account <alias>');
  }

  if (accountExists(alias)) {
    // A persisted keypair does not imply the account contract is live on the rollup the node currently
    // serves: a clean-room run rebuilds the rollup while `.accounts/` survives, so the constructor that
    // emits the Schnorr signing-key note never ran on the fresh chain. Deploy it now if it is not already
    // initialized, otherwise acting as this alias later fails private execution with `Failed to get a note`.
    const stored = loadAccount(alias);
    console.log(`Account '${alias}' already exists at ${stored.address.toString()}`);
    const ctx = await setupContext();
    const account = await ctx.wallet.createSchnorrAccount(
      stored.secret,
      stored.salt,
      deriveSchnorrSigningKey(stored.secret),
    );
    await ensureAccountDeployed(alias, account, ctx.wallet, ctx.paymentMethod);
    return;
  }

  const ctx = await setupContext();
  await getOrCreateAccount(alias, ctx.wallet, ctx.paymentMethod);
  console.log(`Saved alias '${alias}' to yarn-project/.accounts/${alias}.json`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
