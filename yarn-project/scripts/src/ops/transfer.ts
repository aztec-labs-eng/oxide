import { TxHash } from '@aztec/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';
import { encodeTransferMeta } from '@oxide/oxide-lib/transfer_meta.js';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';

async function main() {
  const fromAlias = process.argv[2];
  const toAlias = process.argv[3];
  const amountStr = process.argv[4];
  const memo = process.argv[5];
  if (!fromAlias || !toAlias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:transfer <from-alias> <to-alias> <amount> [memo]');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({
    aliases: [fromAlias, toAlias],
    tee: true,
    l2Token: true,
  });
  await syncDeposits(ctx, fromAlias);
  const { accounts, wallet, node, paymentMethod, teeSigner, l2Token } = ctx;
  const from = accounts[fromAlias];
  const to = accounts[toAlias];

  console.log(`Transferring ${amount} from ${fromAlias} → ${toAlias}`);

  const { receipt } = await ops.submit({ wallet, node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner!,
    operations: [
      {
        kind: 'transfer',
        from: from.address,
        to: to.address,
        amount,
        meta: memo === undefined ? undefined : encodeTransferMeta({ memo }),
      },
    ],
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  transfer tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
