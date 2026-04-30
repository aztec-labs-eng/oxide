import { loadContractArtifact, type NoirCompiledContract } from '@aztec/aztec.js/abi';
import { EthAddress } from '@aztec/aztec.js/addresses';
import { Contract } from '@aztec/aztec.js/contracts';
import * as ops from '@oxide/oxide-client/operations.js';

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

  const { receipt, tokenOperation, signOutput } = await ops.withdraw(
    { wallet: ctx.wallet, node: ctx.node, signer: ctx.teeSigner!, contract: token, paymentMethod: ctx.paymentMethod },
    from.address,
    l1Recipient,
    amount,
    nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
  );
  console.log(`  burn tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);

  const blob = Buffer.from(
    JSON.stringify({
      burnTxHash: receipt.txHash.toString(),
      l1Recipient: l1Recipient.toString(),
      amount: amount.toString(),
      anchorBlockHash: (await tokenOperation.anchorBlockHeader.hash()).toString(),
      exitSignature: {
        sLo: signOutput.exitSignatures[0].sLo.toString(),
        sHi: signOutput.exitSignatures[0].sHi.toString(),
        eLo: signOutput.exitSignatures[0].eLo.toString(),
        eHi: signOutput.exitSignatures[0].eHi.toString(),
      },
    }),
  ).toString('base64');

  console.log('');
  console.log('Once the burn epoch is proven on L1 (testnet: minutes to hours), finalize with:');
  console.log('');
  console.log(`  yarn workspace @oxide/scripts ops:withdraw-finalize ${fromAlias} ${blob}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
