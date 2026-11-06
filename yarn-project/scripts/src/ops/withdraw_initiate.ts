import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { setupContext } from '@oxide/deploy-lib/setup.js';
import {
  buildStablecoinWithdrawal,
  readStablecoinWithdrawalFee,
} from '@oxide/oxide-client/executors/stablecoin_withdrawal_executor.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';

import { writeFile } from 'node:fs/promises';

import { exportFinalizationRequest } from '../lib/finalization_request_file.js';
import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';
import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';
import {
  assertPortalTakesNoFundingCut,
  assertStablecoinWithdrawalExecutorBinding,
  loadWithdrawalDeployment,
} from './withdrawal_deployment.js';

/**
 * Initiate a stablecoin withdrawal of `amount` from an alias on L2 to `l1-recipient`. The Portal, token, L2 token
 * and stablecoin withdrawal executor come from `scripts/.env` (see `.env.example`); the executor's on-chain binding is
 * checked against that Portal and token before anything is sent.
 *
 *   ops:withdraw-initiate <from-alias> <l1-recipient> <amount>
 */
async function main() {
  const fromAlias = process.argv[2];
  const l1RecipientStr = process.argv[3];
  const amountStr = process.argv[4];
  if (!fromAlias || !l1RecipientStr || !amountStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-initiate <from-alias> <l1-recipient> <amount> ' +
        '(the tx broadcasts no finalization request, so only the owner or a holder of the request file can finalize)',
    );
  }
  const l1Recipient = EthAddress.fromString(l1RecipientStr);
  const deployment = loadWithdrawalDeployment();
  const amount = BigInt(amountStr);

  const ctx = await setupContext({
    aliases: [fromAlias],
    tee: true,
    portal: true,
    l2Token: true,
    portalAddress: deployment.portal,
    l2TokenAddress: deployment.l2Token,
  });
  await syncDeposits(ctx, fromAlias);
  const { accounts, wallet, node, teeSigner, l2Token } = ctx;
  const [, , withdrawalFee] = await Promise.all([
    assertStablecoinWithdrawalExecutorBinding(ctx.l1Client, deployment),
    assertPortalTakesNoFundingCut(ctx.l1Client, deployment),
    readStablecoinWithdrawalFee(ctx.l1Client, deployment.executor),
  ]);
  const from = accounts[fromAlias];

  console.log(`Initiating withdraw of ${amount} from ${fromAlias} → L1 ${l1Recipient.toString()}`);

  // The L1 sender signs `recover` if the payout fails.
  const recoveryAccount = EthAddress.fromString(ctx.l1Client.account.address);
  const { operation, recoverySalt } = buildStablecoinWithdrawal({
    from: from.address,
    executor: { address: deployment.executor, fee: withdrawalFee },
    recipient: l1Recipient,
    relayerTip: 0n,
    amount,
    proverTip: 0n,
    recoveryAccount,
  });

  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, from.address);
  const { receipt, withdrawals } = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner,
    // The tx broadcasts no finalization request, so no relayer or prover finds the withdrawal, and nobody can collect
    // a tip.
    operations: [operation],
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  initiation tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  // Machine-parseable sentinel so orchestrators capture the initiation tx hash unambiguously, rather than
  // scraping the first 0x… token from stdout (which would match an account address logged at setup).
  console.log(`INITIATION_TX_HASH=${receipt.txHash.toString()}`);
  console.log(`  recovery: ${recoveryAccount.toString()} signs recover with salt ${recoverySalt.toString()}`);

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
