import { EthAddress } from '@aztec/aztec.js/addresses';
import { jsonStringify } from '@aztec/foundation/json-rpc';
import { TxHash } from '@aztec/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';
import { fromInitiation } from '@oxide/oxide-client/withdrawal_record.js';

import { writeFileSync } from 'node:fs';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';
import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';

async function main() {
  const fromAlias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const amountStr = process.argv[4];
  const processorTipStr = process.argv[5];
  const proverTipStr = process.argv[6];
  if (!fromAlias || !l1RecipientStr || !amountStr || !processorTipStr || !proverTipStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-initiate <from-alias> <l1-recipient> <amount> ' +
        '<processor-tip> <prover-tip> (tips in token base units; below the subsidy floors means no relaying)',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const amount = BigInt(amountStr);
  const processorTip = BigInt(processorTipStr);
  const proverTip = BigInt(proverTipStr);

  const ctx = await setupContext({
    aliases: [fromAlias],
    tee: true,
    l2Token: true,
  });
  await syncDeposits(ctx, fromAlias);
  const { accounts, wallet, node, teeSigner, l2Token } = ctx;
  const from = accounts[fromAlias];

  console.log(
    `Initiating withdraw of ${amount} from ${fromAlias} → L1 ${l1Recipient.toString()} ` +
      `(processorTip=${processorTip}, proverTip=${proverTip})`,
  );

  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, from.address);
  const initiation = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [{ kind: 'withdraw', from: from.address, l1Recipient, amount, processorTip, proverTip }],
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  const { receipt } = initiation;
  console.log(`  burn tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  // Machine-parseable sentinel so orchestrators capture the burn tx hash unambiguously, rather than
  // scraping the first 0x… token from stdout (which would match an account address logged at setup).
  console.log(`BURN_TX_HASH=${receipt.txHash.toString()}`);

  // Nothing on-chain records a withdrawal, so the record is written out here: `withdraw-finalize` rebuilds
  // everything else from it. A wallet that lost the file re-reads it from the burn's `Withdraw` event.
  const recordFile = `withdrawal-${receipt.txHash.toString()}.json`;
  writeFileSync(recordFile, jsonStringify(fromInitiation(initiation, 0)));
  console.log(`  withdrawal record: ${recordFile}`);

  console.log('');
  console.log('Once the burn epoch is proven on L1 (testnet: minutes to an hour), finalize with:');
  console.log('');
  console.log(`  yarn workspace @oxide/scripts ops:withdraw-finalize ${receipt.txHash.toString()} ${recordFile}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
