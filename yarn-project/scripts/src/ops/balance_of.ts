import { setupContext } from '../lib/setup.js';

async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:balance-of <alias>');
  }

  const { accounts, l2Token } = await setupContext({ aliases: [alias], l2Token: true });
  const account = accounts[alias];

  const { result } = await l2Token.methods.balance_of_private(account.address).simulate({ from: account.address });
  console.log(`${alias} (${account.address.toString()}): ${result}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
