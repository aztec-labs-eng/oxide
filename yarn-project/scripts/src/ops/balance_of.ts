import { setupContext } from '@oxide/deploy-lib/setup.js';

import { storeRecordedDeposits } from '../lib/stored_deposits.js';

async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:balance-of <alias>');
  }

  const ctx = await setupContext({ aliases: [alias], l2Token: true });
  await storeRecordedDeposits(ctx, alias);
  const account = ctx.accounts[alias];

  const { result } = await ctx.l2Token.methods.balance_of(account.address).simulate({ from: account.address });
  console.log(`${alias} (${account.address.toString()}): ${result}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
