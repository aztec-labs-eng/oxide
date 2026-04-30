import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { Contract } from '@aztec/aztec.js/contracts';

import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };

import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';

async function main() {
  const alias = process.argv[2];
  if (!alias) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:balance-of <alias>');
  }

  const ctx = await setupContext({ aliases: [alias] });
  const account = ctx.accounts[alias];
  const tokenAddress = env.l2TokenAddress();

  const tokenInstance = await ctx.node.getContract(tokenAddress);
  if (!tokenInstance) {
    throw new Error(`L2 token instance not registered at ${tokenAddress.toString()}`);
  }
  const artifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(tokenInstance, artifact);

  const token = Contract.at(tokenAddress, artifact, ctx.wallet);
  const { result } = await token.methods.balance_of_private(account.address).simulate({ from: account.address });
  console.log(`${alias} (${account.address.toString()}): ${result}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
