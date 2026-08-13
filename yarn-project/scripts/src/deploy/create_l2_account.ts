import { Fr } from '@aztec/aztec.js/fields';

import * as accountStore from '@oxide/deploy-lib/account_store.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { deriveSchnorrSigningKey } from '@oxide/oxide-client/account_keys.js';

import { ensureAccountDeployedSponsored } from '../ops/sponsored_fpc.js';

/**
 * Create (or repair) a local alias account, deployed with a sponsored fee (the canonical SponsoredFPC pays).
 *
 * A persisted keypair does not imply the account contract is live on the rollup the node currently
 * serves — a clean-room run rebuilds the rollup while `.accounts/` survives, so the constructor that
 * emits the Schnorr signing-key note never ran on the fresh chain and acting as the alias later fails
 * private execution with `Failed to get a note`. The deploy gate on the live initialization status
 * repairs that case.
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
    const stored = accountStore.load(alias);
    account = await ctx.wallet.createSchnorrAccount(stored.secret, stored.salt, deriveSchnorrSigningKey(stored.secret));
    console.log(`  loaded ${alias} → ${stored.address.toString()}`);
  } else {
    const secret = Fr.random();
    const salt = Fr.random();
    account = await ctx.wallet.createSchnorrAccount(secret, salt, deriveSchnorrSigningKey(secret));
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
