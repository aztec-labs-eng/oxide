import { BlockNumber, CheckpointNumber, EpochNumber } from '@aztec/foundation/branded-types';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxEffect, TxHash } from '@aztec/stdlib/tx';

export const L1_TRANSACTION_GAS_CAP = 2n ** 24n;

export interface ObservedTx {
  epochNumber: EpochNumber;
  checkpointNumber: CheckpointNumber;
  blockNumber: BlockNumber;
  txIndexInBlock: number;
  txEffect: TxEffect;
}

export interface TxRef {
  epochNumber: EpochNumber;
  checkpointNumber: CheckpointNumber;
  blockNumber: BlockNumber;
  txHash: TxHash;
}

export function portalId(portal: EthAddress): string {
  return portal.toString().toLowerCase();
}

/** Copy of `obj` without `undefined`-valued entries, so spreading it over defaults cannot clobber them. */
export function omitUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as Partial<T>;
}

export interface PortalContext {
  l1Portal: EthAddress;
  l2Portal: AztecAddress;
  token: EthAddress;
  subsidyManager: EthAddress;
}

export interface Binding {
  rollupVersion: Fr;
  chainId: Fr;
  epochDuration: number;
}
