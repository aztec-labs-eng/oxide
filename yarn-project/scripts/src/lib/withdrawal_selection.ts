import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { Wallet } from '@aztec-labs/aztec.js/wallet';
import { TxHash } from '@aztec-labs/stdlib/tx';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import { OxideTokenContract } from '@oxide/noir-contracts.js/OxideToken';
import type { ChainDataSource } from '@oxide/oxide-client/chain_data_source.js';
import { importFinalizationRequest } from '@oxide/oxide-client/withdrawal_finalization_request.js';
import type { WithdrawalInTx } from '@oxide/oxide-client/withdrawal_in_tx.js';
import { recoverWithdrawals } from '@oxide/oxide-client/withdrawal_recovery.js';
import type { ExportedFinalizationRequest } from '@oxide/oxide-lib/withdrawal_finalization_request.js';

import { readFile } from 'node:fs/promises';

/**
 * How a finalize script names its withdrawal: by the owner's recovery data, which a restored owner wallet reads, or by
 * an exported finalization request.
 */
export type WithdrawalSelection =
  | { kind: 'recoveryData'; ownerAlias: string; initiationTxHash: TxHash; withdrawalIndex: number }
  | { kind: 'finalizationRequest'; path: string };

export const WITHDRAWAL_SELECTION_USAGE =
  '<owner-alias> <initiation-tx-hash> <withdrawal-index> | --finalization-request <finalization-request.json>\n' +
  '  With an alias, a fresh PXE restores the owner account and reads the withdrawal from its recovery data.\n' +
  '  <withdrawal-index> is the withdrawal position in the initiation tx; use 0 for the only withdrawal.';

export function parseWithdrawalSelection(args: string[]): WithdrawalSelection {
  const requestFlagIndex = args.indexOf('--finalization-request');
  if (requestFlagIndex !== -1) {
    const path = args[requestFlagIndex + 1];
    if (!path) {
      throw new Error('--finalization-request needs a file path.');
    }
    return { kind: 'finalizationRequest', path };
  }
  const [ownerAlias, initiationTxHash, indexStr] = args;
  if (!ownerAlias || !initiationTxHash || indexStr === undefined) {
    throw new Error(`Usage: ${WITHDRAWAL_SELECTION_USAGE}`);
  }
  const withdrawalIndex = Number(indexStr);
  if (!/^\d+$/.test(indexStr) || !Number.isInteger(withdrawalIndex) || withdrawalIndex < 0 || withdrawalIndex > 255) {
    throw new Error(`withdrawal-index must be a non-negative integer, got: ${indexStr}`);
  }
  return { kind: 'recoveryData', ownerAlias, initiationTxHash: TxHash.fromString(initiationTxHash), withdrawalIndex };
}

/** Reconstruct and verify the selected withdrawal. */
export async function loadSelectedWithdrawal(
  selection: WithdrawalSelection,
  ctx: {
    chain: ChainDataSource;
    portal: OxidePortalContract;
    l2Token: AztecAddress;
    wallet?: Pick<Wallet, 'getPrivateEvents'>;
    owner?: AztecAddress;
  },
): Promise<WithdrawalInTx> {
  const portal = {
    l2Token: ctx.l2Token,
    l1Portal: ctx.portal.address,
    teeRegistry: await ctx.portal.getTeeRegistry(),
    rollupVersion: await ctx.portal.getRollupVersion(),
    l1ChainId: ctx.portal.getChainId(),
  };
  if (selection.kind === 'finalizationRequest') {
    const exported = JSON.parse(await readFile(selection.path, 'utf8')) as ExportedFinalizationRequest;
    return await importFinalizationRequest({ chain: ctx.chain, portal, exported });
  }
  if (!ctx.wallet || !ctx.owner) {
    throw new Error('Recovering a withdrawal from private events needs the owner wallet.');
  }
  const { withdrawals, failures } = await recoverWithdrawals({
    wallet: ctx.wallet,
    chain: ctx.chain,
    portal,
    owner: ctx.owner,
    recoveryEventMetadata: OxideTokenContract.events.WithdrawalRecoveryChunk,
    filter: { txHash: selection.initiationTxHash },
  });
  if (failures.length > 0) {
    throw new Error(`Could not reconstruct the withdrawals of ${selection.initiationTxHash}: ${failures[0].reason}`);
  }
  const withdrawal = withdrawals.find(w => w.withdrawalIndex === selection.withdrawalIndex);
  if (!withdrawal) {
    throw new Error(
      `No withdrawal ${selection.withdrawalIndex} of ${selection.ownerAlias} in tx ${selection.initiationTxHash} ` +
        `(found indices ${withdrawals.map(w => w.withdrawalIndex).join(', ') || 'none'})`,
    );
  }
  return withdrawal;
}
