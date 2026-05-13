import { type NoirCompiledContract, loadContractArtifact } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Contract } from '@aztec/aztec.js/contracts';

import * as ops from '@oxide/oxide-client/l2_operations.js';

import assertedTokenJson from '../../../../noir-projects/asserted_token_contract/target/asserted_token_contract-AssertedTokenContract.json' with { type: 'json' };
import * as env from '../lib/env.js';
import { setupContext } from '../lib/setup.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';

async function main() {
  const fromAlias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const amountStr = process.argv[4];
  if (!fromAlias || !l1RecipientStr || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:withdraw-initiate <from-alias> <l1-recipient> <amount>');
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [fromAlias], tee: true });
  const from = ctx.accounts[fromAlias];
  const tokenAddr = env.l2TokenAddress();

  const tokenInstance = await ctx.node.getContract(tokenAddr);
  if (!tokenInstance) {
    throw new Error(`L2 token instance not registered at ${tokenAddr.toString()}`);
  }
  const tokenArtifact = loadContractArtifact(assertedTokenJson as NoirCompiledContract);
  await ctx.wallet.registerContract(tokenInstance, tokenArtifact);
  const token = Contract.at(tokenAddr, tokenArtifact, ctx.wallet);

  console.log(`Initiating withdraw of ${amount} from ${fromAlias} → L1 ${l1Recipient.toString()}`);

  const { receipt } = await ops.submit(
    { wallet: ctx.wallet, node: ctx.node, paymentMethod: ctx.paymentMethod },
    from.address,
    [
      {
        contract: token,
        signer: ctx.teeSigner!,
        operations: [{ kind: 'withdraw', from: from.address, l1Recipient, amount }],
        resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
      },
    ],
  );
  console.log(`  burn tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);

  console.log('');
  console.log('Once the burn epoch is proven on L1 (testnet: minutes to an hour), finalize with:');
  console.log('');
  console.log(`  yarn workspace @oxide/scripts ops:withdraw-finalize ${receipt.txHash.toString()}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
