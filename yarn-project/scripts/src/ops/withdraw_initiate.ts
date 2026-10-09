import { EthAddress } from '@aztec-labs/aztec.js/addresses';
import { TxHash } from '@aztec-labs/stdlib/tx';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { buildPlainWithdrawal } from '@oxide/oxide-client/executors/plain_withdrawal_executor.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';
import { exportFinalizationRequest } from '@oxide/oxide-client/withdrawal_finalization_request.js';

import { writeFile } from 'node:fs/promises';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';
import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';
import {
  assertPlainWithdrawalExecutorBinding,
  assertPortalTakesNoFundingCut,
  loadWithdrawalDeployment,
} from './withdrawal_deployment.js';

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
  const deploymentEnv = parseDeploymentEnvFlag(process.argv);
  const version = parseStringFlag(process.argv, 'version');
  if (!version) {
    throw new Error('--version is required.');
  }
  const deployment = await loadWithdrawalDeployment(VersionState.forDeploymentEnv(deploymentEnv, version));
  const amount = BigInt(amountStr);
  const processorTip = BigInt(processorTipStr);
  const proverTip = BigInt(proverTipStr);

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
  await assertPlainWithdrawalExecutorBinding(ctx.l1Client, deployment);
  await assertPortalTakesNoFundingCut(ctx.l1Client, deployment);
  const from = accounts[fromAlias];

  console.log(
    `Initiating withdraw of ${amount} from ${fromAlias} → L1 ${l1Recipient.toString()} ` +
      `(processorTip=${processorTip}, proverTip=${proverTip})`,
  );

  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, from.address);
  const { receipt, withdrawals } = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [
      buildPlainWithdrawal({
        from: from.address,
        executor: deployment.executor,
        recipient: l1Recipient,
        relayerTip: processorTip,
        amount,
        proverTip,
      }),
    ],
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  initiation tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  // Machine-parseable sentinel so orchestrators capture the initiation tx hash unambiguously, rather than
  // scraping the first 0x… token from stdout (which would match an account address logged at setup).
  console.log(`INITIATION_TX_HASH=${receipt.txHash.toString()}`);

  // A finalizer without the owner's keys needs this finalization request. The owner can also finalize from its
  // recovery data, the encrypted `WithdrawalRecoveryDataChunk` events, with a fresh PXE.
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
