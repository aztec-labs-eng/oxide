import { EthAddress } from '@aztec/foundation/eth-address';

import { PoolAbi } from '@oxide/l1-contracts';
import type { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { type ProcessWithdrawalRequest, toRewardContextArgs } from '@oxide/l1-contracts/pool.js';

import { writeFileSync } from 'node:fs';
import { type Hex, encodeFunctionData } from 'viem';

import * as env from './env.js';

/** L1 call for a current-version relayer to execute blindly through its OperationExecutor, paying out in
 *  `payoutToken`. Consumed by the current tree's `ops:broadcast-l1-operation`. */
export interface L1OperationPayload {
  target: Hex;
  payoutToken: Hex;
  calldata: Hex;
}

/**
 * Write refund requests as an L1-operation payload: a strict `Pool.processWithdrawals` batch targeting this
 * portal's Pool, paying out in the portal's underlying token. Floors are zeroed — the executing relayer
 * guards its own profitability through the OperationExecutor's `minPayout`, and the named exit subsidy
 * manager is what makes the batch quote clear it.
 */
export async function emitRefundL1Operation(
  portal: OxidePortalContract,
  file: string,
  requests: ProcessWithdrawalRequest[],
): Promise<void> {
  const pool = await portal.getPool();
  const payoutToken = await portal.getUnderlying();
  const subsidyManager = EthAddress.fromString(env.exitSubsidyManagerAddress());
  const calldata = encodeFunctionData({
    abi: PoolAbi,
    functionName: 'processWithdrawals',
    args: [
      portal.address.toString(),
      subsidyManager.toString(),
      requests.map(r => ({ processData: r.processData, subsidyContext: toRewardContextArgs(r.subsidyContext) })),
      { perOp: 0n, batch: 0n },
    ],
  });
  const payload: L1OperationPayload = {
    target: pool.toString() as Hex,
    payoutToken: payoutToken.toString() as Hex,
    calldata,
  };
  writeFileSync(file, JSON.stringify(payload, null, 2) + '\n');
  console.log(`  ${requests.length} refund(s) encoded; broadcast the payload from the current-version tree.`);
  console.log(`L1_OP_PAYLOAD=${file}`);
}
