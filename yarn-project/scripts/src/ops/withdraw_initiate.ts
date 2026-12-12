import { TxHash } from '@aztec-labs/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';

import { writeFile } from 'node:fs/promises';

import { exportFinalizationRequest } from '../lib/finalization_request_file.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { storeRecordedDeposits } from '../lib/stored_deposits.js';
import { parseExecutorCall } from './executor_call.js';
import { sponsoredFeePaymentMethod } from './sponsored_fpc.js';

/**
 * Initiate a withdrawal of `amount` from an alias on L2 through an executor. The Portal and L2 token come from
 * `scripts/.env` (see `.env.example`). The executor deployment decides the format of `--user-payload`.
 *
 *   ops:withdraw-initiate <from-alias> <amount> --executor <address> --user-payload <hex>
 */
async function main() {
  const fromAlias = process.argv[2];
  const amountStr = process.argv[3];
  if (!fromAlias || !amountStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-initiate <from-alias> <amount> --executor <address> ' +
        '--user-payload <hex> (the tx broadcasts no finalization request, so only the owner or a holder of the ' +
        'request file can finalize)',
    );
  }
  const { executor, userPayload } = parseExecutorCall(process.argv);
  const amount = BigInt(amountStr);

  const ctx = await setupContext({ aliases: [fromAlias], tee: true, portal: true, l2Token: true });
  await storeRecordedDeposits(ctx, fromAlias);
  const { accounts, wallet, node, teeSigner, l2Token } = ctx;
  const from = accounts[fromAlias];

  console.log(`Initiating withdraw of ${amount} from ${fromAlias} through executor ${executor.toString()}`);

  const paymentMethod = await sponsoredFeePaymentMethod(node, wallet);
  const { receipt, withdrawals } = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner,
    // The tx broadcasts no finalization request, so no relayer or prover finds the withdrawal, and nobody can collect
    // a prover tip.
    operations: [{ kind: 'withdraw', from: from.address, executor, userPayload, amount, proverTip: 0n }],
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  initiation tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  // Machine-parseable sentinel so orchestrators capture the initiation tx hash unambiguously, rather than
  // scraping the first 0x… token from stdout (which would match an account address logged at setup).
  console.log(`INITIATION_TX_HASH=${receipt.txHash.toString()}`);

  // A finalizer without the owner's keys needs this finalization request. The owner can also finalize from its
  // recovery data, the encrypted `WithdrawalRecoveryChunk` events, with a fresh PXE.
  const [withdrawal] = withdrawals;
  const requestPath = `finalization-request-${receipt.txHash.toString()}-${withdrawal.withdrawalIndex}.json`;
  await writeFile(requestPath, JSON.stringify(exportFinalizationRequest(withdrawal, l2Token.address), null, 2));
  console.log(`  finalization request: ${requestPath}`);

  console.log('');
  console.log('Once the initiation epoch is proven on L1 (testnet: minutes to an hour), finalize with either of:');
  console.log('');
  console.log(
    `  yarn workspace @oxide/scripts ops:withdraw-finalize ${fromAlias} ${receipt.txHash.toString()} ${withdrawal.withdrawalIndex}`,
  );
  console.log(`  yarn workspace @oxide/scripts ops:withdraw-finalize --finalization-request ${requestPath}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
