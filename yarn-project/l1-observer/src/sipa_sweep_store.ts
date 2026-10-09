import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { Address } from 'viem';

const STATE_SCHEMA_VERSION = 1;

export type SipaSweepStatus = 'unfunded' | 'sweepable' | 'dust' | 'stranded';

export interface SipaSweepRow {
  label: string;
  sipa: Address;
  token: Address;
  firstSeen: number;
  l2TxHash: string;
  depositFee?: string;
  forwardingTable?: Address;
  status: SipaSweepStatus;
}

type LegacySipaSweepRow = Omit<SipaSweepRow, 'status'> & { status?: SipaSweepStatus; unfunded?: boolean };

export interface SipaSweepState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  cursorByBroadcaster: Record<string, number>;
  processedTxs: Record<string, number>;
  rows: SipaSweepRow[];
}

export interface SipaSweepStore {
  load(): Promise<SipaSweepState>;
  save(state: SipaSweepState): Promise<void>;
}

export function emptySipaSweepState(): SipaSweepState {
  return { schemaVersion: STATE_SCHEMA_VERSION, cursorByBroadcaster: {}, processedTxs: {}, rows: [] };
}

export class S3SipaSweepStore implements SipaSweepStore {
  constructor(
    private readonly location: { bucket: string; key: string },
    private readonly s3: Pick<S3Client, 'send'>,
  ) {}

  async load(): Promise<SipaSweepState> {
    const body = await this.read();
    return body === undefined ? emptySipaSweepState() : parseSipaSweepState(body, this.describe());
  }

  async save(state: SipaSweepState): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.location.bucket,
        Key: this.location.key,
        Body: JSON.stringify(state),
        ContentType: 'application/json',
      }),
    );
  }

  private async read(): Promise<string | undefined> {
    try {
      const result = await this.s3.send(new GetObjectCommand({ Bucket: this.location.bucket, Key: this.location.key }));
      return result.Body?.transformToString();
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchKey') {
        return undefined;
      }
      throw error;
    }
  }

  private describe(): string {
    return `s3://${this.location.bucket}/${this.location.key}`;
  }
}

export function parseSipaSweepState(raw: string, where: string): SipaSweepState {
  const value: unknown = JSON.parse(raw);
  const state = value as Partial<SipaSweepState> | null;
  if (
    state === null ||
    typeof state !== 'object' ||
    state.schemaVersion !== STATE_SCHEMA_VERSION ||
    !isRecord(state.cursorByBroadcaster) ||
    !isRecord(state.processedTxs) ||
    !Array.isArray(state.rows)
  ) {
    throw new Error(`${where} is not a version ${STATE_SCHEMA_VERSION} SIPA sweep state`);
  }
  return { ...(state as SipaSweepState), rows: (state.rows as LegacySipaSweepRow[]).map(withStatus) };
}

function withStatus(row: LegacySipaSweepRow): SipaSweepRow {
  const { unfunded, ...rest } = row;
  return { ...rest, status: row.status ?? (unfunded === true ? 'unfunded' : 'sweepable') };
}

function isRecord(value: unknown): value is Record<string, number> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
