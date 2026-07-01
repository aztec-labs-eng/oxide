import type { AztecNode } from '@aztec/aztec.js/node';
import { BlockNumber } from '@aztec/foundation/branded-types';

import type { EnvRegistryPublicConfig } from '../config/env_registry.js';
import { l2NetworkName } from '../deposits/l1_utils.js';
import { type L2LogCursor, LogCursorSources, type StateStore } from '../state/types.js';

type WithdrawalCursorStore = Pick<StateStore, 'getL2Cursor' | 'upsertL2Cursor'>;
type ProvenBlockNode = Pick<AztecNode, 'getProvenBlockNumber'>;
type WithdrawalCursorConfig = Pick<EnvRegistryPublicConfig, 'l2Token' | 'rollupVersion'>;

/**
 * Resolve the conservative L2 replay point for withdrawal discovery.
 *
 * The cursor is seeded once on a fresh state DB so operators do not replay all historical withdrawals. It is not
 * advanced here because Atlatl keeps unfinished withdrawal jobs in memory; moving the cursor past a discovered but
 * unpublished withdrawal could make a restart forget it.
 */
export async function resolveWithdrawalStartBlock(
  store: WithdrawalCursorStore,
  node: ProvenBlockNode,
  publicConfig: WithdrawalCursorConfig,
): Promise<BlockNumber> {
  const key = withdrawalCursorKey(publicConfig);
  const existing = await store.getL2Cursor(key);
  if (existing) {
    return blockNumberFromBigint(existing.blockNumber);
  }

  const provenBlock = await node.getProvenBlockNumber();
  await store.upsertL2Cursor({
    ...key,
    blockNumber: BigInt(provenBlock),
    lastPolledAt: new Date(),
  });
  return provenBlock;
}

function withdrawalCursorKey(
  publicConfig: WithdrawalCursorConfig,
): Pick<L2LogCursor, 'source' | 'networkName' | 'address'> {
  return {
    source: LogCursorSources.withdrawalDiscovery,
    networkName: l2NetworkName(publicConfig.rollupVersion),
    address: publicConfig.l2Token,
  };
}

function blockNumberFromBigint(value: bigint): BlockNumber {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`stored withdrawal cursor block ${value} is outside the supported block number range.`);
  }
  return BlockNumber(Number(value));
}
