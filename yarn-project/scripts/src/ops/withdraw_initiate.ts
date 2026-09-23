import { EthAddress } from '@aztec/aztec.js/addresses';
import { TxHash } from '@aztec/stdlib/tx';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';
import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';
import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';
import { assertPlainWithdrawalExecutorBinding, loadWithdrawalDeployment } from './withdrawal_deployment.js';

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
  const from = accounts[fromAlias];
  // The FPC cut is the payload's own choice: `--fpc-beneficiary` and `--fpc-cut` name it, and both default to none.
  const fpcBeneficiaryFlag = parseStringFlag(process.argv, 'fpc-beneficiary');
  const fpcCutFlag = parseStringFlag(process.argv, 'fpc-cut');
  const userPayload = encodePlainWithdrawalPayload({
    recipient: l1Recipient,
    relayerTip: processorTip,
    fpcBeneficiary: fpcBeneficiaryFlag ? EthAddress.fromString(fpcBeneficiaryFlag) : EthAddress.ZERO,
    fpcCut: fpcCutFlag ? BigInt(fpcCutFlag) : 0n,
  });

  console.log(
    `Initiating withdraw of ${amount} from ${fromAlias} → L1 ${l1Recipient.toString()} ` +
      `(processorTip=${processorTip}, proverTip=${proverTip}, fpcCut=${fpcCutFlag ?? '0'})`,
  );

  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, from.address);
  const { receipt } = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [
      { kind: 'withdraw', from: from.address, executor: deployment.executor, userPayload, amount, proverTip },
    ],
    plainWithdrawalExecutor: deployment.executor,
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  burn tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  // Machine-parseable sentinel so orchestrators capture the burn tx hash unambiguously, rather than
  // scraping the first 0x… token from stdout (which would match an account address logged at setup).
  console.log(`BURN_TX_HASH=${receipt.txHash.toString()}`);

  console.log('');
  console.log('Once the burn epoch is proven on L1 (testnet: minutes to an hour), finalize with:');
  console.log('');
  // `withdraw-finalize` requires the withdrawal index because a burn tx may emit multiple `publish_withdrawal`
  // entries. This script only submitted one, so the index is 0.
  console.log(`  yarn workspace @oxide/scripts ops:withdraw-finalize ${receipt.txHash.toString()} 0`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
