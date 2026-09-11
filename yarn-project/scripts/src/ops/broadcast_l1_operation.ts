import { EthAddress } from '@aztec/foundation/eth-address';

import * as env from '@oxide/deploy-lib/env.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { broadcastL1Operation, registerSipaBroadcaster } from '@oxide/oxide-client/broadcaster.js';
import { L1OperationCondition, computeL1OperationId } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { readFileSync } from 'node:fs';

import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';

/**
 * Broadcast an L1-operation payload `{target, payoutToken, calldata}` (as emitted by an old tree's
 * `--emit-l1-op` refund ops) on this version's SIPA broadcaster, for relayers to execute through the
 * OperationExecutor. The payload rides as public call arguments, so it is only recoverable while the node
 * still holds the broadcast tx — relayers must poll faster than finalization. Machine-readable output:
 * `OPERATION_ID=0x…` (the content hash the relayer keys the operation by).
 *
 * The payload may carry an optional `condition`, which a relayer holds the operation until. It defaults to
 * `{"kind":"immediate"}`, which is what a refund proof wants: executable as soon as it is seen. The other kinds
 * are `{"kind":"balance","token":"0x…","recipient":"0x…"}` and `{"kind":"broadcastBlockProven"}`.
 *
 * Usage: ops:broadcast-l1-operation <payload-file> <sender-alias>
 */
async function main() {
  const file = process.argv[2];
  const senderAlias = process.argv[3];
  if (!file || !senderAlias) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:broadcast-l1-operation <payload-file> <sender-alias>');
  }

  const payload = JSON.parse(readFileSync(file, 'utf8')) as {
    target: string;
    payoutToken: string;
    calldata: string;
    condition?: { kind: string; token?: string; recipient?: string };
  };
  const target = EthAddress.fromString(payload.target);
  const payoutToken = EthAddress.fromString(payload.payoutToken);
  if (!/^0x[0-9a-fA-F]*$/.test(payload.calldata)) {
    throw new Error(`${file}: calldata is not a hex string`);
  }
  const calldata = Buffer.from(payload.calldata.slice(2), 'hex');
  const condition = parseCondition(file, payload.condition);

  const { accounts, node, wallet } = await setupContext({ aliases: [senderAlias] });
  const sender = accounts[senderAlias];
  const broadcaster = await registerSipaBroadcaster(node, wallet, env.sipaBroadcasterAddress());

  const operation = { target, payoutToken, calldata, condition };
  const operationId = computeL1OperationId(operation);
  console.log(
    `Broadcasting L1 operation ${operationId}: target ${target.toString()}, payout token ${payoutToken.toString()}, ` +
      `${calldata.length} calldata bytes, condition ${condition.kind}`,
  );
  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, sender.address);
  const { receipt } = await broadcastL1Operation(broadcaster, operation).send({
    from: sender.address,
    fee: { paymentMethod },
  });
  console.log(`  broadcast mined in L2 block ${receipt.blockNumber} (${receipt.txHash.toString()})`);
  console.log(`OPERATION_ID=${operationId}`);
}

function parseCondition(file: string, condition: { kind?: string } | undefined): L1OperationCondition {
  if (!condition) {
    return L1OperationCondition.immediate();
  }
  switch (condition.kind) {
    case 'immediate':
      return L1OperationCondition.immediate();
    case 'broadcastBlockProven':
      return L1OperationCondition.broadcastBlockProven();
    case 'balance': {
      const { token, recipient } = condition as { token?: string; recipient?: string };
      if (!token || !recipient) {
        throw new Error(`${file}: balance condition needs both a token and a recipient`);
      }
      return L1OperationCondition.balance(EthAddress.fromString(token), EthAddress.fromString(recipient));
    }
    default:
      throw new Error(`${file}: unknown condition kind ${condition.kind}`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
