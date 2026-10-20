import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';

import type { BroadcastCursor } from './broadcast_scan.js';

export interface StateStore<T> {
  load(): Promise<T>;
  save(state: T): Promise<void>;
}

export interface StateCodec<T> {
  empty(): T;
  parse(raw: string, where: string): T;
}

export interface S3Location {
  bucket: string;
  key: string;
}

export class S3StateStore<T> implements StateStore<T> {
  constructor(
    private readonly location: S3Location,
    private readonly s3: Pick<S3Client, 'send'>,
    private readonly codec: StateCodec<T>,
  ) {}

  async load(): Promise<T> {
    const body = await this.read();
    return body === undefined ? this.codec.empty() : this.codec.parse(body, this.describe());
  }

  async save(state: T): Promise<void> {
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

export type RowState<R, V extends number> = BroadcastCursor & { schemaVersion: V; rows: R[] };

export function parseRowState<R, V extends number>(
  raw: string,
  expected: { schemaVersion: V; what: string },
  where: string,
): RowState<R, V> {
  const value: unknown = JSON.parse(raw);
  const state = value as Partial<RowState<R, V>> | null;
  if (
    state === null ||
    typeof state !== 'object' ||
    state.schemaVersion !== expected.schemaVersion ||
    !isRecord(state.cursorByBroadcaster) ||
    !isRecord(state.processedTxs) ||
    !Array.isArray(state.rows)
  ) {
    throw new Error(`${where} is not a version ${expected.schemaVersion} ${expected.what} state`);
  }
  return state as RowState<R, V>;
}

function isRecord(value: unknown): value is Record<string, number> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
