import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { PrivateEvent, PrivateEventFilter, Wallet } from '@aztec-labs/aztec.js/wallet';
import type { EventMetadataDefinition } from '@aztec-labs/stdlib/abi';
import type { TxHash } from '@aztec-labs/stdlib/tx';

import type { PortalDomain } from '@oxide/oxide-lib/types.js';
import { assembleRecoveryData, decodeRecoveryData } from '@oxide/oxide-lib/withdrawal_recovery_data.js';

import type { ChainDataSource } from './chain_data_source.js';
import type { SubmittedWithdrawal } from './submitted_withdrawals.js';
import { verifyWithdrawalInTx } from './withdrawal_in_tx.js';

/**
 * A withdrawal the owner's wallet reconstructed from its recovery data, the `WithdrawalRecoveryDataChunk` events, and
 * matched against the source tx. The owner needs it only when no relayer finalizes the withdrawal.
 */
export interface RecoveredWithdrawal extends SubmittedWithdrawal {
  l2Token: AztecAddress;
}

export interface WithdrawalRecoveryFailure {
  txHash: TxHash;
  error: string;
}

export interface WithdrawalRecoveryResult {
  withdrawals: RecoveredWithdrawal[];
  /** Transactions whose recovery data could not be reconstructed or did not match the transaction. */
  failures: WithdrawalRecoveryFailure[];
}

type WithdrawalRecoveryDataChunkEvent = PrivateEvent<{ chunk: bigint[] }>;

/**
 * Discover the owner's withdrawals from the `WithdrawalRecoveryDataChunk` events of `portal.l2Token`. Register the
 * token contract with the wallet, store its immutables, and let the wallet sync first. Each transaction's events are
 * read as one ordered group, so a repeated read replaces the group instead of adding to it. Continuation events extend
 * the data of one withdrawal; they are not withdrawals of their own.
 */
export async function recoverWithdrawals(args: {
  wallet: Pick<Wallet, 'getPrivateEvents'>;
  chain: Pick<ChainDataSource, 'getTxEffect'>;
  portal: PortalDomain;
  owner: AztecAddress;
  /** The `WithdrawalRecoveryDataChunk` event metadata of the caller's OxideToken bindings. */
  recoveryEvent: EventMetadataDefinition;
  filter?: Pick<PrivateEventFilter, 'fromBlock' | 'toBlock' | 'txHash'>;
}): Promise<WithdrawalRecoveryResult> {
  const events = await args.wallet.getPrivateEvents<{ chunk: bigint[] }>(args.recoveryEvent, {
    ...args.filter,
    contractAddress: args.portal.l2Token,
    scopes: [args.owner],
  });

  const result: WithdrawalRecoveryResult = { withdrawals: [], failures: [] };
  for (const [txHash, group] of groupByTx(events)) {
    try {
      result.withdrawals.push(...(await recoverTxGroup(args, txHash, group)));
    } catch (error) {
      result.failures.push({ txHash, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** One transaction's withdrawals, in event order. Throws when any withdrawal of the transaction does not verify. */
async function recoverTxGroup(
  args: { chain: Pick<ChainDataSource, 'getTxEffect'>; portal: PortalDomain; owner: AztecAddress },
  txHash: TxHash,
  events: WithdrawalRecoveryDataChunkEvent[],
): Promise<RecoveredWithdrawal[]> {
  const assembled = assembleRecoveryData(events.map(({ event }) => event.chunk.map(value => new Fr(value))));
  const effect = (await args.chain.getTxEffect(txHash))?.data;
  if (!effect) {
    throw new Error(`Tx effect not found for hash ${txHash}`);
  }
  const recovered: RecoveredWithdrawal[] = [];
  for (const encoded of assembled) {
    const { finalizationData, privateData } = decodeRecoveryData(encoded);
    const withdrawal = { txHash, withdrawalIndex: encoded.withdrawalIndex, finalizationData };
    await verifyWithdrawalInTx(args.chain, args.portal, withdrawal, effect);
    recovered.push({
      ...withdrawal,
      privateData,
      l2Token: args.portal.l2Token,
      owner: args.owner,
    });
  }
  return recovered;
}

/** Keeps the PXE's order: by block, by transaction, then by event position in the transaction. */
function groupByTx(events: WithdrawalRecoveryDataChunkEvent[]): Array<[TxHash, WithdrawalRecoveryDataChunkEvent[]]> {
  const groups = new Map<string, [TxHash, WithdrawalRecoveryDataChunkEvent[]]>();
  for (const event of events) {
    const key = event.metadata.txHash.toString();
    const group = groups.get(key) ?? [event.metadata.txHash, []];
    group[1].push(event);
    groups.set(key, group);
  }
  return [...groups.values()];
}
