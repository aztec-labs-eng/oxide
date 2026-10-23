import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';

const STATE_SCHEMA_VERSION = 1;

export const REFUND_FLOWS = ['frozen_notes_refund', 'frozen_deposit_refund', 'unprocessed_deposit_refund'] as const;

export type RefundFlow = (typeof REFUND_FLOWS)[number];

export interface MigrationRefundRow {
  l1ToL2Next: string;
  depositsUntil: string;
  l1Cursor: string;
  unprocessed: number;
  refunded: Record<RefundFlow, number>;
}

export interface MigrationRefundState {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  portals: Record<string, MigrationRefundRow>;
}

export interface MigrationRefundStore {
  load(): Promise<MigrationRefundState>;
  save(state: MigrationRefundState): Promise<void>;
}

export function emptyMigrationRefundState(): MigrationRefundState {
  return { schemaVersion: STATE_SCHEMA_VERSION, portals: {} };
}

export function parseMigrationRefundState(raw: string, where: string): MigrationRefundState {
  const state = JSON.parse(raw) as Partial<MigrationRefundState> | null;
  const portals = state?.portals;
  if (state?.schemaVersion !== STATE_SCHEMA_VERSION || typeof portals !== 'object' || portals === null) {
    throw new Error(`${where} is not a version ${STATE_SCHEMA_VERSION} migration refund state`);
  }
  return state as MigrationRefundState;
}

export class S3MigrationRefundStore implements MigrationRefundStore {
  constructor(
    private readonly location: { bucket: string; key: string },
    private readonly s3: Pick<S3Client, 'send'>,
  ) {}

  async load(): Promise<MigrationRefundState> {
    const { bucket, key } = this.location;
    try {
      const result = await this.s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const body = await result.Body?.transformToString();
      return body === undefined
        ? emptyMigrationRefundState()
        : parseMigrationRefundState(body, `s3://${bucket}/${key}`);
    } catch (error) {
      if ((error as { name?: string }).name === 'NoSuchKey') {
        return emptyMigrationRefundState();
      }
      throw error;
    }
  }

  async save(state: MigrationRefundState): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.location.bucket,
        Key: this.location.key,
        Body: JSON.stringify(state),
        ContentType: 'application/json',
      }),
    );
  }
}
