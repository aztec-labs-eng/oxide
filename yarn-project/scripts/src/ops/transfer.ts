import { Fr } from '@aztec/aztec.js/fields';
import { TxHash } from '@aztec/stdlib/tx';

import { TRANSFER_META_LEN } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';

// The meta blob is opaque here; the only convention is the byte packing: 31 bytes per field, big-endian, zero-padded.
const META_BYTES_PER_FIELD = 31;

function parseMetaHex(hex: string): Fr[] {
  const bytes = Buffer.from(hex.replace(/^0x/i, ''), 'hex');
  if (bytes.length === 0 || bytes.toString('hex') !== hex.replace(/^0x/i, '').toLowerCase()) {
    throw new Error(`meta must be a non-empty hex byte string, got "${hex}"`);
  }
  const capacity = TRANSFER_META_LEN * META_BYTES_PER_FIELD;
  if (bytes.length > capacity) {
    throw new Error(`meta is ${bytes.length} bytes; max ${capacity}`);
  }
  const padded = Buffer.alloc(capacity);
  bytes.copy(padded);
  return Array.from({ length: TRANSFER_META_LEN }, (_, i) => {
    const chunk = Buffer.alloc(32);
    padded.copy(chunk, 1, i * META_BYTES_PER_FIELD, (i + 1) * META_BYTES_PER_FIELD);
    return Fr.fromBuffer(chunk);
  });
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

  const { receipt } = await ops.submit({ wallet, node }, from.address, {
    contract: l2Token,
    signer: teeSigner!,
    operations: [
      {
        kind: 'transfer',
        from: from.address,
        to: to.address,
        amount,
        meta: metaHex === undefined ? undefined : parseMetaHex(metaHex),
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
