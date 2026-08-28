import { EthAddress } from '@aztec/aztec.js/addresses';
import { TxHash } from '@aztec/stdlib/tx';

import * as env from '@oxide/deploy-lib/env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import {
  PlainWithdrawalExecutorContract,
  assertPlainWithdrawalExecutorBinding,
} from '@oxide/l1-contracts/plain_withdrawal_executor.js';
import { registerSipaBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import * as ops from '@oxide/oxide-client/l2_operations.js';
import { encodePlainWithdrawalPayload } from '@oxide/oxide-lib/plain_withdrawal.js';

import { buildSpendMetadataFor } from '../lib/spend_metadata.js';
import { syncDeposits } from '../lib/sync_deposits.js';
import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';

async function main() {
  const fromAlias = process.argv[2];
  const recipientStr = process.argv[3];
  const amountStr = process.argv[4];
  const processorTipStr = process.argv[5];
  const proverTipStr = process.argv[6];
  if (!fromAlias || !recipientStr || !amountStr || !processorTipStr || !proverTipStr) {
    throw new Error(
      'Usage: yarn workspace @oxide/scripts ops:withdraw-initiate <from-alias> <l1-recipient> <amount> ' +
        '<processor-tip> <prover-tip> (tips in token base units; below the subsidy floors means no relaying)',
    );
  }
  const recipient = EthAddress.fromString(recipientStr);
  const executor = EthAddress.fromString(env.plainWithdrawalExecutorAddress());
  const amount = BigInt(amountStr);
  const processorTip = BigInt(processorTipStr);
  const proverTip = BigInt(proverTipStr);

  const ctx = await setupContext({
    aliases: [fromAlias],
    tee: true,
    l2Token: true,
  });
  await syncDeposits(ctx, fromAlias);
  const { accounts, wallet, node, teeSigner, portal, l2Token } = ctx;
  await assertPlainWithdrawalExecutorBinding(new PlainWithdrawalExecutorContract(portal.client, executor), portal);
  const from = accounts[fromAlias];
  const userPayload = encodePlainWithdrawalPayload({ recipient, relayerTip: processorTip });
  const broadcaster = await registerSipaBroadcaster(node, wallet, env.sipaBroadcasterAddress());

  console.log(
    `Initiating withdraw of ${amount} from ${fromAlias} to ${recipient.toString()} ` +
      `(relayerTip=${processorTip}, proverTip=${proverTip})`,
  );

  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, from.address);
  const { receipt } = await ops.submit({ wallet, chain: node, paymentMethod }, from.address, {
    contract: l2Token,
    signer: teeSigner,
    operations: [{ kind: 'withdraw', from: from.address, executor, userPayload, amount, proverTip }],
    withdrawalPayloadBroadcaster: broadcaster,
    plainWithdrawalExecutor: executor,
    fpcFundingCut: await portal.getFpcFundingCut(),
    portalFrozen: await portal.isFrozen(),
    resolveSpendMetadata: nullified => buildSpendMetadataFor(fromAlias, nullified.creationTxHash),
    resolveDepositSpendMetadata: () => buildSpendMetadataFor(fromAlias, TxHash.zero()),
  });
  console.log(`  burn tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  // Machine-parseable sentinel so orchestrators capture the burn tx hash unambiguously, rather than
  // scraping the first 0x… token from stdout (which would match an account address logged at setup).
  console.log(`BURN_TX_HASH=${receipt.txHash.toString()}`);
  console.log(`USER_PAYLOAD=0x${userPayload.toString('hex')}`);

  console.log('');
  console.log('Once the burn epoch is proven on L1 (testnet: minutes to an hour), finalize with:');
  console.log('');
  // `withdraw-finalize` requires the withdrawal index because a burn tx may emit multiple `publish_withdrawal`
  // entries. This script only submitted one, so the index is 0.
  console.log(
    `  yarn workspace @oxide/scripts ops:withdraw-finalize ${receipt.txHash.toString()} 0 0x${userPayload.toString('hex')}`,
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
