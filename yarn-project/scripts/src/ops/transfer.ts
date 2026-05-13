import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { Contract } from '@aztec/aztec.js/contracts';

import * as ops from '@oxide/oxide-client/l2_operations.js';

import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };
import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';

async function main() {
  const fromAlias = process.argv[2];
  const toAlias = process.argv[3];
  const amountStr = process.argv[4];
  if (!fromAlias || !toAlias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:transfer <from-alias> <to-alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [fromAlias, toAlias], tee: true });
  const from = ctx.accounts[fromAlias];
  const to = ctx.accounts[toAlias];
  const tokenAddr = env.l2TokenAddress();

  const tokenInstance = await ctx.node.getContract(tokenAddr);
  if (!tokenInstance) {
    throw new Error(`L2 token instance not registered at ${tokenAddr.toString()}`);
  }
  const tokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(tokenInstance, tokenArtifact);
  const token = Contract.at(tokenAddr, tokenArtifact, ctx.wallet);

  console.log(`Transferring ${amount} from ${fromAlias} → ${toAlias}`);

  const { receipt } = await ops.submit(
    { wallet: ctx.wallet, node: ctx.node, paymentMethod: ctx.paymentMethod },
    from.address,
    [
      {
        contract: token,
        signer: ctx.teeSigner!,
        operations: [{ kind: 'transfer', from: from.address, to: to.address, amount }],
        resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
      },
    ],
  );
  console.log(`  transfer tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
