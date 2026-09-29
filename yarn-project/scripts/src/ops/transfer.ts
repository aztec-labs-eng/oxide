import { Fr } from '@aztec-labs/aztec.js/fields';
import { bufferAsFields } from '@aztec-labs/stdlib/abi';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';
import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';

function parseMetaHex(hex: string, metaLen: number): Fr[] {
  const bytes = Buffer.from(hex.replace(/^0x/i, ''), 'hex');
  if (bytes.length === 0 || bytes.toString('hex') !== hex.replace(/^0x/i, '').toLowerCase()) {
    throw new Error(`meta must be a non-empty hex byte string, got "${hex}"`);
  }
  const capacity = (metaLen - 1) * (Fr.SIZE_IN_BYTES - 1);
  if (bytes.length > capacity) {
    throw new Error(`meta is ${bytes.length} bytes; max ${capacity}`);
  }
  return bufferAsFields(bytes, metaLen);
}

async function main() {
  const fromAlias = process.argv[2];
  const toAlias = process.argv[3];
  const amountStr = process.argv[4];
  const metaHex = process.argv[5];
  if (!fromAlias || !toAlias || !amountStr) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:transfer <from-alias> <to-alias> <amount> [meta-hex]');
  }
  const amount = BigInt(amountStr);

  const ctx = await setupContext({
    aliases: [fromAlias, toAlias],
    tee: true,
    l2Token: true,
  });
  await syncDeposits(ctx, fromAlias);
  const { accounts, wallet, node, teeSigner, l2Token } = ctx;
  const from = accounts[fromAlias];
  const to = accounts[toAlias];

  console.log(`Transferring ${amount} from ${fromAlias} → ${toAlias}`);

  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, from.address);
  const { receipt } = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner!,
    operations: [
      {
        kind: 'transfer',
        from: from.address,
        to: to.address,
        amount,
        meta: metaHex === undefined ? undefined : parseMetaHex(metaHex, ops.getTransferMetaLen(l2Token.artifact)),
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
