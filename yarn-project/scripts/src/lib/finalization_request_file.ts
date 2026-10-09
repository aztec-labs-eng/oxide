import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { TxHash } from '@aztec-labs/stdlib/tx';

import type { ChainDataSource } from '@oxide/oxide-client/chain_data_source.js';
import { type WithdrawalInTx, verifyWithdrawalInTx } from '@oxide/oxide-client/withdrawal_in_tx.js';
import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import type { WithdrawalFinalizationData } from '@oxide/oxide-lib/withdrawal_finalization_data.js';
import {
  decodeFinalizationRequest,
  encodeFinalizationRequest,
} from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import type { Hex } from 'viem';

/** A finalization request handed over offchain. It names its initiation tx, because no broadcast tx does. */
export interface ExportedFinalizationRequest {
  txHash: string;
  l2Token: string;
  request: Hex;
}

/** Hand a withdrawal of `l2Token` to a finalizer offchain, for example one without the owner's keys. */
export function exportFinalizationRequest(
  withdrawal: WithdrawalInTx,
  l2Token: AztecAddress,
): ExportedFinalizationRequest {
  const request = encodeFinalizationRequest(withdrawal.finalizationData);
  return { txHash: withdrawal.txHash.toString(), l2Token: l2Token.toString(), request: `0x${request.toString('hex')}` };
}

/** Read back an exported finalization request, and verify it against its initiation tx. */
export async function importFinalizationRequest(args: {
  chain: Pick<ChainDataSource, 'getTxEffect'>;
  portal: PortalDomain;
  exported: ExportedFinalizationRequest;
}): Promise<WithdrawalInTx> {
  const l2Token = AztecAddress.fromStringUnsafe(args.exported.l2Token);
  if (!l2Token.equals(args.portal.l2Token)) {
    throw new Error(`Finalization request belongs to token ${l2Token}, not ${args.portal.l2Token}.`);
  }
  const withdrawal = {
    txHash: TxHash.fromString(args.exported.txHash),
    finalizationData: decodeFinalizationRequestHex(args.exported.request),
  };
  await verifyWithdrawalInTx(args.chain, args.portal, withdrawal);
  return withdrawal;
}

/** Parse the `request` field of an {@link ExportedFinalizationRequest}. */
function decodeFinalizationRequestHex(request: Hex): WithdrawalFinalizationData {
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(request)) {
    throw new Error('Finalization request must be a hex byte string.');
  }
  return decodeFinalizationRequest(Buffer.from(request.slice(2), 'hex'));
}
