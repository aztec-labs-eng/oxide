import {
  ConditionalCheckFailedException,
  DeleteItemCommand,
  type DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';

import { RegistrationWindowExpired } from './verification.js';

export interface L1LockTimings {
  leaseMs: number;
  renewMs: number;
  pollMs: number;
  acquireTimeoutMs: number;
}

const DEFAULT_TIMINGS: L1LockTimings = {
  leaseMs: 180_000,
  renewMs: 60_000,
  pollMs: 5_000,
  acquireTimeoutMs: 10 * 60_000,
};

export class L1LeaseLost extends Error {
  constructor(sender: string) {
    super(`L1 sender lease for ${sender} is no longer held`);
    this.name = 'L1LeaseLost';
  }
}

/**
 * A DynamoDB lease serialising one L1 sender's transactions across registrar processes. ECS overlaps the old and
 * new task on every deploy, and both would otherwise take the same pending nonce from the RPC.
 *
 * One registration holds the lease at a time, which the coordinator's in-process slot already guarantees. Every
 * acquisition writes a fresh token, so a renewal or release from an earlier acquisition cannot touch a later one.
 */
export class L1SenderLock {
  private readonly timings: L1LockTimings;
  private current?: { token: string; timer: NodeJS.Timeout };

  constructor(
    private readonly db: DynamoDBClient,
    private readonly table: string,
    private readonly sender: string,
    private readonly holder: string,
    timings: Partial<L1LockTimings> = {},
    private readonly now: () => number = Date.now,
    private readonly log: (message: string, fields?: Record<string, unknown>) => void = () => {},
  ) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(sender)) throw new Error('invalid L1 sender');
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
  }

  private key() {
    return { LockId: { S: this.sender.toLowerCase() } };
  }

  /** Polls until the lease is ours. With a deadline, gives up with RegistrationWindowExpired once it passes. */
  async acquire(deadlineMs?: number): Promise<void> {
    if (this.current) throw new Error('L1 sender lease is already held by this process');
    const token = randomUUID();
    const giveUpAt = Math.min(this.now() + this.timings.acquireTimeoutMs, deadlineMs ?? Infinity);
    for (;;) {
      const now = this.now();
      try {
        await this.db.send(
          new PutItemCommand({
            TableName: this.table,
            Item: {
              ...this.key(),
              HolderId: { S: this.holder },
              LeaseToken: { S: token },
              ExpiresAt: { N: String(now + this.timings.leaseMs) },
            },
            ConditionExpression: 'attribute_not_exists(LockId) OR ExpiresAt < :now',
            ExpressionAttributeValues: { ':now': { N: String(now) } },
          }),
        );
        break;
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
      }
      if (this.now() + this.timings.pollMs > giveUpAt) {
        if (deadlineMs !== undefined && giveUpAt === deadlineMs) throw new RegistrationWindowExpired(deadlineMs);
        throw new Error(`timed out waiting for the L1 sender lease for ${this.sender}`);
      }
      await new Promise(resolve => setTimeout(resolve, this.timings.pollMs));
    }
    const timer = setInterval(() => {
      void this.extend(token).catch(error => this.log('L1 sender lease renewal failed', { error: String(error) }));
    }, this.timings.renewMs);
    timer.unref();
    this.current = { token, timer };
  }

  /** Extends the lease, failing unless this acquisition still holds it. Call it right before every L1 send. */
  async assertHeld(): Promise<void> {
    if (!this.current) throw new L1LeaseLost(this.sender);
    await this.extend(this.current.token);
  }

  private async extend(token: string): Promise<void> {
    try {
      await this.db.send(
        new UpdateItemCommand({
          TableName: this.table,
          Key: this.key(),
          UpdateExpression: 'SET ExpiresAt = :expires',
          ConditionExpression: 'LeaseToken = :token AND ExpiresAt >= :now',
          ExpressionAttributeValues: {
            ':token': { S: token },
            ':now': { N: String(this.now()) },
            ':expires': { N: String(this.now() + this.timings.leaseMs) },
          },
        }),
      );
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) throw new L1LeaseLost(this.sender);
      throw error;
    }
  }

  /** Never throws: a lease left behind expires on its own. */
  async release(): Promise<void> {
    const current = this.current;
    if (!current) return;
    this.current = undefined;
    clearInterval(current.timer);
    try {
      await this.db.send(
        new DeleteItemCommand({
          TableName: this.table,
          Key: this.key(),
          ConditionExpression: 'LeaseToken = :token',
          ExpressionAttributeValues: { ':token': { S: current.token } },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) {
        this.log('L1 sender lease release failed', { error: String(error) });
      }
    }
  }
}
