// Registrar-side lease mutations. Only the registrar role may call these operations.
import {
  type AttributeValue,
  type DynamoDBClient,
  GetItemCommand,
  ScanCommand,
  TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';

import { type TeeTarget, parseTarget } from './target_registry.js';

export type { TeeTarget } from './target_registry.js';

export type Admission = Pick<TeeTarget, 'teeAddress' | 'instanceId' | 'bootGeneration' | 'releaseId' | 'ip' | 'port'>;
export type LeaseIdentity = Pick<TeeTarget, 'teeAddress' | 'instanceId' | 'bootGeneration'>;
export interface WorkerClaim {
  owner: string;
  fence: number;
}

function leaseEnd(now: number, leaseMs: number): number {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 5_000 || leaseMs > 300_000) {
    throw new Error('lease must be between 5 and 300 seconds');
  }
  return now + leaseMs;
}

function key(identity: LeaseIdentity): Record<string, AttributeValue> {
  return { TeeAddress: { S: identity.teeAddress } };
}

function ownerValues(identity: LeaseIdentity): Record<string, AttributeValue> {
  return {
    ':instance': { S: identity.instanceId },
    ':generation': { S: identity.bootGeneration },
  };
}

const OWNER = 'InstanceId = :instance AND BootGeneration = :generation';

export class RegistryWriter {
  constructor(
    private readonly client: DynamoDBClient,
    private readonly table: string,
    private readonly claimTable: string,
    private readonly now: () => number = Date.now,
  ) {}

  private claimCheck(identity: LeaseIdentity, claim: WorkerClaim, now: number) {
    return {
      TableName: this.claimTable,
      Key: { InstanceId: { S: identity.instanceId } },
      ConditionExpression:
        '#owner = :owner AND Fence = :fence AND BootGeneration = :generation AND TeeAddress = :tee AND ClaimExpiresAt > :now',
      ExpressionAttributeNames: { '#owner': 'Owner' },
      ExpressionAttributeValues: {
        ':owner': { S: claim.owner },
        ':fence': { N: String(claim.fence) },
        ':generation': { S: identity.bootGeneration },
        ':tee': { S: identity.teeAddress },
        ':now': { N: String(now) },
      },
    };
  }

  async get(identity: LeaseIdentity): Promise<TeeTarget | undefined> {
    const result = await this.client.send(
      new GetItemCommand({
        TableName: this.table,
        Key: key(identity),
        ConsistentRead: true,
      }),
    );
    const target = result.Item && parseTarget(result.Item);
    return target && target.instanceId === identity.instanceId && target.bootGeneration === identity.bootGeneration
      ? target
      : undefined;
  }

  /** Coordinator reconciliation reads every row; DynamoDB TTL is only a cleanup hint. */
  async list(): Promise<TeeTarget[]> {
    const targets: TeeTarget[] = [];
    let cursor: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.client.send(
        new ScanCommand({
          TableName: this.table,
          ConsistentRead: true,
          ExclusiveStartKey: cursor,
        }),
      );
      for (const item of page.Items ?? []) {
        const target = parseTarget(item);
        if (target) targets.push(target);
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return targets;
  }

  /** Call only after reviewed release verification, checkpointed registration, and a sealed probe. */
  async admit(admission: Admission, claim: WorkerClaim, leaseMs: number): Promise<void> {
    const now = this.now();
    const expires = leaseEnd(now, leaseMs);
    const item: Record<string, AttributeValue> = {
      TeeAddress: { S: admission.teeAddress },
      InstanceId: { S: admission.instanceId },
      BootGeneration: { S: admission.bootGeneration },
      ReleaseId: { S: admission.releaseId },
      Ip: { S: admission.ip },
      Port: { N: String(admission.port) },
      Status: { S: 'READY' },
      LeaseExpiresAt: { N: String(expires) },
      ExpiresAt: { N: String(Math.ceil(expires / 1000)) },
    };
    if (!parseTarget(item)) throw new Error('invalid admission record');
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          { ConditionCheck: this.claimCheck(admission, claim, now) },
          {
            Put: {
              TableName: this.table,
              Item: item,
              ConditionExpression: 'attribute_not_exists(TeeAddress) OR LeaseExpiresAt <= :now',
              ExpressionAttributeValues: { ':now': { N: String(now) } },
            },
          },
        ],
      }),
    );
  }

  /** Renew only after a new sealed probe and a matching host boot generation. */
  async renewReady(identity: LeaseIdentity, claim: WorkerClaim, leaseMs: number): Promise<void> {
    const now = this.now();
    const expires = leaseEnd(now, leaseMs);
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          { ConditionCheck: this.claimCheck(identity, claim, now) },
          {
            Update: {
              TableName: this.table,
              Key: key(identity),
              UpdateExpression: 'SET LeaseExpiresAt = :expires, ExpiresAt = :ttl',
              ConditionExpression: `${OWNER} AND #status = :ready AND LeaseExpiresAt > :now`,
              ExpressionAttributeNames: { '#status': 'Status' },
              ExpressionAttributeValues: {
                ...ownerValues(identity),
                ':ready': { S: 'READY' },
                ':now': { N: String(now) },
                ':expires': { N: String(expires) },
                ':ttl': { N: String(Math.ceil(expires / 1000)) },
              },
            },
          },
        ],
      }),
    );
  }

  /** Stop handing out new attestations now; pinned requests remain until both lease and deadline end. */
  async drain(identity: LeaseIdentity, claim: WorkerClaim, drainMs: number): Promise<number> {
    const now = this.now();
    if (!Number.isSafeInteger(drainMs) || drainMs < 1_000 || drainMs > 3_600_000) {
      throw new Error('drain must be between 1 and 3600 seconds');
    }
    const deadline = now + drainMs;
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          { ConditionCheck: this.claimCheck(identity, claim, now) },
          {
            Update: {
              TableName: this.table,
              Key: key(identity),
              UpdateExpression: 'SET #status = :draining, DrainDeadlineAt = :deadline, ExpiresAt = :ttl',
              ConditionExpression: `${OWNER} AND #status = :ready AND LeaseExpiresAt > :now`,
              ExpressionAttributeNames: { '#status': 'Status' },
              ExpressionAttributeValues: {
                ...ownerValues(identity),
                ':ready': { S: 'READY' },
                ':draining': { S: 'DRAINING' },
                ':now': { N: String(now) },
                ':deadline': { N: String(deadline) },
                ':ttl': { N: String(Math.ceil(deadline / 1000)) },
              },
            },
          },
        ],
      }),
    );
    return deadline;
  }

  /** Continued liveness probes are required even during the drain window. */
  async renewDraining(identity: LeaseIdentity, claim: WorkerClaim, deadline: number, leaseMs: number): Promise<void> {
    const now = this.now();
    if (!Number.isSafeInteger(deadline) || deadline <= now) throw new Error('drain deadline passed');
    const expires = Math.min(leaseEnd(now, leaseMs), deadline);
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          { ConditionCheck: this.claimCheck(identity, claim, now) },
          {
            Update: {
              TableName: this.table,
              Key: key(identity),
              UpdateExpression: 'SET LeaseExpiresAt = :expires',
              ConditionExpression: `${OWNER} AND #status = :draining AND DrainDeadlineAt = :deadline AND LeaseExpiresAt > :now`,
              ExpressionAttributeNames: { '#status': 'Status' },
              ExpressionAttributeValues: {
                ...ownerValues(identity),
                ':draining': { S: 'DRAINING' },
                ':deadline': { N: String(deadline) },
                ':now': { N: String(now) },
                ':expires': { N: String(expires) },
              },
            },
          },
        ],
      }),
    );
  }

  /** On failed probe or observed restart, remove the old identity before admitting a replacement. */
  async revoke(identity: LeaseIdentity, claim: WorkerClaim): Promise<void> {
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          { ConditionCheck: this.claimCheck(identity, claim, this.now()) },
          {
            Delete: {
              TableName: this.table,
              Key: key(identity),
              ConditionExpression: OWNER,
              ExpressionAttributeValues: ownerValues(identity),
            },
          },
        ],
      }),
    );
  }

  /** Remove an orphan only while the current claim no longer names its generation. */
  async revokeStale(identity: LeaseIdentity): Promise<void> {
    await this.client.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            ConditionCheck: {
              TableName: this.claimTable,
              Key: { InstanceId: { S: identity.instanceId } },
              ConditionExpression:
                'attribute_not_exists(InstanceId) OR attribute_not_exists(BootGeneration) OR BootGeneration <> :generation OR TeeAddress <> :tee',
              ExpressionAttributeValues: {
                ':generation': { S: identity.bootGeneration },
                ':tee': { S: identity.teeAddress },
              },
            },
          },
          {
            Delete: {
              TableName: this.table,
              Key: key(identity),
              ConditionExpression: OWNER,
              ExpressionAttributeValues: ownerValues(identity),
            },
          },
        ],
      }),
    );
  }
}
