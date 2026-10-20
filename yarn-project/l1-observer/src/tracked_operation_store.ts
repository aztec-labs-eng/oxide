import type { S3Client } from '@aws-sdk/client-s3';
import type { Address, Hex } from 'viem';

import { type RowState, type S3Location, S3StateStore, type StateStore, parseRowState } from './s3_state_store.js';

const STATE_SCHEMA_VERSION = 1;

export type TrackedKind = 'swap' | 'bridge' | 'refund';

export interface TrackedOperationRow {
  label: string;
  kind: TrackedKind;
  target: Address;
  calldata: Hex;
  recipient: Address;
  token: Address;
  threshold: string;
  nullifiers?: Hex[];
  calldata?: Hex;
  simulation?: string;
  l2TxHash: string;
  broadcastAt: number;
  firstSeen: number;
  fundedAt?: number;
  failingSince?: number;
  simulation?: string;
}

export type TrackedOperationState = RowState<TrackedOperationRow, typeof STATE_SCHEMA_VERSION>;

export type TrackedOperationStore = StateStore<TrackedOperationState>;

export function emptyTrackedOperationState(): TrackedOperationState {
  return { schemaVersion: STATE_SCHEMA_VERSION, cursorByBroadcaster: {}, processedTxs: {}, rows: [] };
}

export function parseTrackedOperationState(raw: string, where: string): TrackedOperationState {
  return parseRowState(raw, { schemaVersion: STATE_SCHEMA_VERSION, what: 'tracked L1 operation' }, where);
}

export class S3TrackedOperationStore extends S3StateStore<TrackedOperationState> {
  constructor(location: S3Location, s3: Pick<S3Client, 'send'>) {
    super(location, s3, { empty: emptyTrackedOperationState, parse: parseTrackedOperationState });
  }
}
