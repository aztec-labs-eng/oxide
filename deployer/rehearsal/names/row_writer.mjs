import { parseAbi, zeroAddress } from 'viem';

import { planForwardingRows, readLiveRow, sameRow } from '../../dist/forwarding_table/forwarding_table.js';
import { requireValue } from '../../dist/lib/commands.js';
import { waitForReceipt } from '../../dist/lib/l1_receipt.js';

const abi = parseAbi([
  'function addRow(address token, address portal, (uint8 intent, uint128 beneficiaryFee, uint128 sweepTip)[] intents)',
  'function addIntents(address token, (uint8 intent, uint128 beneficiaryFee, uint128 sweepTip)[] intents)',
]);

export async function writeRows(client, wallet, table, rows) {
  const hashes = {};
  for (const { key, token, target, recorded } of rows) {
    const live = await readLiveRow(client, table, token);
    if (sameRow(live, target)) continue;
    requireValue(
      sameRow(live, recorded ?? { portal: zeroAddress, intents: {} }),
      `row ${key} changed outside the deployer`,
    );
    const config = planForwardingRows(
      { [key]: { token, ...target } },
      live.portal === zeroAddress ? {} : { [key]: live },
    )[key];
    const intents = config.intents.map(([intent, beneficiaryFee, sweepTip]) => ({
      intent,
      beneficiaryFee: BigInt(beneficiaryFee),
      sweepTip: BigInt(sweepTip),
    }));
    const request = {
      address: table,
      abi,
      functionName: config.create ? 'addRow' : 'addIntents',
      args: config.create ? [token, target.portal, intents] : [token, intents],
      account: wallet.account,
    };
    await client.simulateContract(request);
    const hash = await wallet.writeContract({ ...request, chain: wallet.chain });
    requireValue((await waitForReceipt(client, hash)).status === 'success', `row ${key} write failed`);
    requireValue(sameRow(await readLiveRow(client, table, token), target), `row ${key} did not update`);
    hashes[key] = hash;
  }
  return hashes;
}
