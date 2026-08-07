import { DeleteItemCommand, type DynamoDBClient, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';

/**
 * DynamoDB lease serializing L1 sends per sender EOA.
 */
export class L1Lock {
  private renewTimer?: NodeJS.Timeout;
  private lockId?: string;
  private readonly timings: LockTimings;

  constructor(
    private readonly ddb: DynamoDBClient,
    private readonly table: string,
    private readonly holder: string,
    timings?: Partial<LockTimings>,
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  /** Poll until the sender's lease is ours, then keep it renewed until release(). */
  async acquire(sender: string): Promise<void> {
    const lockId = sender.toLowerCase();
    const deadline = Date.now() + this.timings.acquireTimeoutMs;
    for (;;) {
      const now = nowSeconds();
      try {
        await this.ddb.send(
          new PutItemCommand({
            TableName: this.table,
            Item: {
              LockId: { S: lockId },
              HolderId: { S: this.holder },
              ExpiresAt: { N: `${now + this.timings.leaseSeconds}` },
            },
            ConditionExpression: 'attribute_not_exists(LockId) OR ExpiresAt < :now',
            ExpressionAttributeValues: { ':now': { N: `${now}` } },
          }),
        );
        break;
      } catch (err) {
        if (!isConditionalCheckFailed(err)) {
          throw err;
        }
        if (Date.now() + this.timings.pollMs > deadline) {
          throw new Error(`Timed out waiting for lock on ${lockId} (another holder has the lease).`);
        }
        await new Promise(r => setTimeout(r, this.timings.pollMs));
      }
    }
    this.lockId = lockId;
    this.renewTimer = setInterval(() => void this.renew(lockId), this.timings.renewMs);
  }

  async release(): Promise<void> {
    clearInterval(this.renewTimer);
    this.renewTimer = undefined;
    if (!this.lockId) {
      return;
    }
    const lockId = this.lockId;
    this.lockId = undefined;
    try {
      await this.ddb.send(
        new DeleteItemCommand({
          TableName: this.table,
          Key: { LockId: { S: lockId } },
          ConditionExpression: 'HolderId = :me',
          ExpressionAttributeValues: { ':me': { S: this.holder } },
        }),
      );
    } catch (err) {
      // Lease expired and was taken over — nothing left to release.
      if (!isConditionalCheckFailed(err)) {
        throw err;
      }
    }
  }

  private async renew(lockId: string): Promise<void> {
    try {
      await this.ddb.send(
        new UpdateItemCommand({
          TableName: this.table,
          Key: { LockId: { S: lockId } },
          UpdateExpression: 'SET ExpiresAt = :exp',
          ConditionExpression: 'HolderId = :me',
          ExpressionAttributeValues: {
            ':exp': { N: `${nowSeconds() + this.timings.leaseSeconds}` },
            ':me': { S: this.holder },
          },
        }),
      );
    } catch (err) {
      // In-flight sends can't be un-sent, so a lost or unreachable lease only warrants noise.
      console.error(`l1 lock renew failed: ${(err as Error).message}`);
    }
  }
}

/** Table created per deployment env by the tee-fleet Terraform module. */
export function l1LockTable(env: string): string {
  return `oxide-l1-lock-${env}`;
}

interface LockTimings {
  leaseSeconds: number;
  renewMs: number;
  pollMs: number;
  acquireTimeoutMs: number;
}

const DEFAULT_TIMINGS: LockTimings = {
  leaseSeconds: 180,
  renewMs: 60_000,
  pollMs: 15_000,
  acquireTimeoutMs: 10 * 60_000,
};

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isConditionalCheckFailed(err: unknown): boolean {
  return (err as { name?: string }).name === 'ConditionalCheckFailedException';
}
