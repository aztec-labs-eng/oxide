import { type BroadcastL1Operation, L1OperationConditionKind } from '@oxide/oxide-lib/l1_operation_calldata.js';

import { type Abi, type Hex, getAbiItem, toFunctionSelector } from 'viem';

import {
  AcrossBridgeEscrowFactoryAbi,
  CCTPBridgeEscrowFactoryAbi,
  OxidePortalAbi,
  SwapEscrowFactoryAbi,
} from './artifacts.js';
import { SipaIntent } from './sipa_factory.js';
import { decodeSipaSweepOperation, decodeSubsidizedDeployAndSweep } from './sipa_sweep_operation.js';
import { LegacySwapEscrowFactoryAbi } from './swap_on_withdraw.js';

export type L1OperationKind =
  | 'withdrawal_finalization'
  | 'refund'
  | 'metadata_sweep'
  | 'sweep'
  | 'swap'
  | 'bridge'
  | 'other';

function selectors(abi: Abi, names: string[]): Set<Hex> {
  return new Set(names.map(name => toFunctionSelector(getAbiItem({ abi, name }) as never)));
}

const REFUND_SELECTORS = selectors(OxidePortalAbi, [
  'refundFrozenNotes',
  'refundFrozenDeposit',
  'refundUnprocessedDeposit',
]);
/** The escrow factories whose `deployAndExecute` calls classify as `swap`. */
export const SWAP_ESCROW_FACTORY_ABIS: Abi[] = [SwapEscrowFactoryAbi, LegacySwapEscrowFactoryAbi];
/** The escrow factories whose `deployAndExecute` calls classify as `bridge`. */
export const BRIDGE_ESCROW_FACTORY_ABIS: Abi[] = [CCTPBridgeEscrowFactoryAbi, AcrossBridgeEscrowFactoryAbi];

const SWAP_SELECTORS = new Set(SWAP_ESCROW_FACTORY_ABIS.flatMap(abi => [...selectors(abi, ['deployAndExecute'])]));
const BRIDGE_SELECTORS = new Set(BRIDGE_ESCROW_FACTORY_ABIS.flatMap(abi => [...selectors(abi, ['deployAndExecute'])]));

/**
 * The kind of a broadcast L1 operation, from its condition and calldata only. A sweep is a `metadata_sweep` only when
 * its calldata carries the intent, i.e. a subsidized deploy-and-sweep.
 */
export function classifyL1Operation(operation: BroadcastL1Operation): L1OperationKind {
  if (operation.condition.kind === L1OperationConditionKind.MessageInOutbox) {
    return 'withdrawal_finalization';
  }
  const deployAndSweep = decodeSubsidizedDeployAndSweep(operation);
  if (deployAndSweep !== undefined) {
    return deployAndSweep.intent === SipaIntent.UpdateMetadata ? 'metadata_sweep' : 'sweep';
  }
  if (decodeSipaSweepOperation(operation) !== undefined) {
    return 'sweep';
  }
  const selector = `0x${operation.calldata.subarray(0, 4).toString('hex')}` as Hex;
  if (REFUND_SELECTORS.has(selector)) {
    return 'refund';
  }
  if (SWAP_SELECTORS.has(selector)) {
    return 'swap';
  }
  if (BRIDGE_SELECTORS.has(selector)) {
    return 'bridge';
  }
  return 'other';
}
