import { EthAddress } from '@aztec/foundation/eth-address';

import * as config from '@oxide/deploy-lib/config.js';
import { setupContext } from '@oxide/deploy-lib/setup.js';
import { broadcastL1Operation, registerSipaBroadcaster } from '@oxide/oxide-client/broadcaster.js';

import { readFileSync } from 'node:fs';
import { type Address, type Hex, encodePacked, keccak256 } from 'viem';

import { getFundedSponsoredFeePaymentMethod } from './sponsored_fpc.js';

/**
 * Broadcast an L1-operation payload `{target, payoutToken, calldata}` (as emitted by an old tree's
 * `--emit-l1-op` refund ops) on this version's SIPA broadcaster, for relayers to execute through the
 * OperationExecutor. The payload rides as public call arguments, so it is only recoverable while the node
 * still holds the broadcast tx — relayers must poll faster than finalization. Machine-readable output:
 * `OPERATION_ID=0x…` (the content hash the relayer keys the operation by).
 *
 * Usage: ops:broadcast-l1-operation <payload-file> <sender-alias>
 */
async function main() {
  const file = process.argv[2];
  const senderAlias = process.argv[3];
  if (!file || !senderAlias) {
    throw new Error('Usage: yarn workspace @oxide/scripts ops:broadcast-l1-operation <payload-file> <sender-alias>');
  }

  const payload = JSON.parse(readFileSync(file, 'utf8')) as { target: string; payoutToken: string; calldata: string };
  const target = EthAddress.fromString(payload.target);
  const payoutToken = EthAddress.fromString(payload.payoutToken);
  if (!/^0x[0-9a-fA-F]*$/.test(payload.calldata)) {
    throw new Error(`${file}: calldata is not a hex string`);
  }
  const calldata = Buffer.from(payload.calldata.slice(2), 'hex');

  const { accounts, node, wallet } = await setupContext({ aliases: [senderAlias] });
  const sender = accounts[senderAlias];
  const broadcaster = await registerSipaBroadcaster(node, wallet, config.sipaBroadcasterAddress());

  const operationId = keccak256(
    encodePacked(
      ['address', 'address', 'bytes'],
      [target.toString() as Address, payoutToken.toString() as Address, payload.calldata as Hex],
    ),
  );
  console.log(
    `Broadcasting L1 operation ${operationId}: target ${target.toString()}, payout token ${payoutToken.toString()}, ` +
      `${calldata.length} calldata bytes`,
  );
  const paymentMethod = await getFundedSponsoredFeePaymentMethod(node, wallet, sender.address);
  const { receipt } = await broadcastL1Operation(broadcaster, target, payoutToken, calldata).send({
    from: sender.address,
    fee: { paymentMethod },
  });
  console.log(`  broadcast mined in L2 block ${receipt.blockNumber} (${receipt.txHash.toString()})`);
  console.log(`OPERATION_ID=${operationId}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
