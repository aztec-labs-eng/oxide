import type { S3Client } from '@aws-sdk/client-s3';

import { type S3Location, S3StateStore, type StateStore } from './s3_state_store.js';

const STATE_SCHEMA_VERSION = 1;

export const REFUND_FLOWS = ['frozen_notes_refund', 'frozen_deposit_refund', 'unprocessed_deposit_refund'] as const;

export type RefundFlow = (typeof REFUND_FLOWS)[number];

export interface TagScan {
  after?: string;
  count: number;
  done: boolean;
  tx?: { hash: string; values: string[] };
}

export interface FrozenPortalRow {
  frozenTipBlock: number;
  l1ToL2Next: string;
  depositsUntil: string;
  l1Cursor: string;
  processed: number;
  unprocessed: number;
  refunded: Record<RefundFlow, number>;
  teeNotes: TagScan;
  requiredNullifiers: TagScan;
}

export interface FrozenItemState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  portals: Record<string, FrozenPortalRow>;
}

export type FrozenItemStore = StateStore<FrozenItemState>;

export function emptyFrozenItemState(): FrozenItemState {
  return { schemaVersion: STATE_SCHEMA_VERSION, portals: {} };
}

export function parseFrozenItemState(raw: string, where: string): FrozenItemState {
  const state = JSON.parse(raw) as Partial<FrozenItemState> | null;
  const portals = state?.portals;
  if (state?.schemaVersion !== STATE_SCHEMA_VERSION || typeof portals !== 'object' || portals === null) {
    throw new Error(`${where} is not a version ${STATE_SCHEMA_VERSION} frozen item state`);
  }
  return state as FrozenItemState;
}

export class S3FrozenItemStore extends S3StateStore<FrozenItemState> {
  constructor(location: S3Location, s3: Pick<S3Client, 'send'>) {
    super(location, s3, { empty: emptyFrozenItemState, parse: parseFrozenItemState });
  }
}
