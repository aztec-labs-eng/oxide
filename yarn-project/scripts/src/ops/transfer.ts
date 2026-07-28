import { TxHash } from '@aztec/stdlib/tx';

import * as ops from '@oxide/oxide-client/l2_operations.js';

import { setupContext } from '../lib/setup.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncUnclaimedDeposits } from '../lib/sync_unclaimed_deposits.js';

async function main() {
  const fromAlias = process.argv[2];
  const toAlias = process.argv[3];
  const amountStr = process.argv[4];
  if (!fromAlias || !toAlias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:transfer <from-alias> <to-alias> <amount>');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({
    aliases: [fromAlias, toAlias],
    tee: true,
    l2Token: true,
  });
  await syncUnclaimedDeposits(ctx, fromAlias);
  const { accounts, wallet, node, paymentMethod, teeSigner, l2Token } = ctx;
  const from = accounts[fromAlias];
  const to = accounts[toAlias];

  console.log(`Transferring ${amount} from ${fromAlias} → ${toAlias}`);

  const { receipt } = await ops.submit({ wallet, node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner!,
    operations: [{ kind: 'transfer', from: from.address, to: to.address, amount }],
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveClaimantMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  transfer tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
