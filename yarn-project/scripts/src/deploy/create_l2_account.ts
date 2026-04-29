import { exists as accountExists, load as loadAccount } from '../lib/account_store.js';
import { getOrCreateAccount, setupContext } from '../lib/setup.js';

async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts deploy:create-l2-account <alias>');
  }

  if (accountExists(alias)) {
    const existing = loadAccount(alias);
    console.log(`Account '${alias}' already exists at ${existing.address.toString()}`);
    return;
  }

  const ctx = await setupContext();
  await getOrCreateAccount(alias, ctx.wallet, ctx.paymentMethod);
  console.log(`Saved alias '${alias}' to scripts/.accounts/${alias}.json`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
