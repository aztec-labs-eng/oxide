import type { SipaIntent } from '@oxide/l1-contracts/sipa_factory.js';

import type { S3Client } from '@aws-sdk/client-s3';
import type { Address } from 'viem';

import { type RowState, type S3Location, S3StateStore, type StateStore, parseRowState } from './s3_state_store.js';

const STATE_SCHEMA_VERSION = 1;

export type SipaSweepStatus = 'unfunded' | 'sweepable' | 'dust' | 'stranded';

export interface SipaSweepRow {
  label: string;
  sipa: Address;
  token: Address;
  firstSeen: number;
  l2TxHash: string;
  depositFee?: string;
  intent?: SipaIntent;
  status: SipaSweepStatus;
}

type LegacySipaSweepRow = Omit<SipaSweepRow, 'status'> & { status?: SipaSweepStatus; unfunded?: boolean };

export type SipaSweepState = RowState<SipaSweepRow, typeof STATE_SCHEMA_VERSION>;

export type SipaSweepStore = StateStore<SipaSweepState>;

export function emptySipaSweepState(): SipaSweepState {
  return { schemaVersion: STATE_SCHEMA_VERSION, cursorByBroadcaster: {}, processedTxs: {}, rows: [] };
}

export class S3SipaSweepStore extends S3StateStore<SipaSweepState> {
  constructor(location: S3Location, s3: Pick<S3Client, 'send'>) {
    super(location, s3, { empty: emptySipaSweepState, parse: parseSipaSweepState });
  }
}

export function parseSipaSweepState(raw: string, where: string): SipaSweepState {
  const state = parseRowState<LegacySipaSweepRow, typeof STATE_SCHEMA_VERSION>(
    raw,
    { schemaVersion: STATE_SCHEMA_VERSION, what: 'SIPA sweep' },
    where,
  );
  return { ...state, rows: state.rows.map(withStatus) };
}

function withStatus(row: LegacySipaSweepRow): SipaSweepRow {
  const { unfunded, ...rest } = row;
  return { ...rest, status: row.status ?? (unfunded === true ? 'unfunded' : 'sweepable') };
}
