import {
  type AttributeValue,
  ConditionalCheckFailedException,
  type DynamoDBClient,
  GetItemCommand,
  ScanCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';

import type { JobRecord, JobStore } from './registrar.js';

export type FleetPhase = 'NEW' | 'REGISTERING' | 'HOOK_COMPLETE' | 'READY' | 'DRAINING' | 'DONE' | 'FAILED';

export interface FleetState {
  instanceId: string;
  owner: string;
  fence: number;
  claimExpiresAt: number;
  phase: FleetPhase;
  phaseUpdatedAt?: number;
  teeAddress?: string;
  identityFingerprint?: string;
  bootGeneration?: string;
  releaseId?: string;
  drainDeadlineAt?: number;
  lastProbeAt?: number;
  lastError?: string;
}

function str(item: Record<string, AttributeValue>, name: string): string | undefined {
  return item[name]?.S;
}
function num(item: Record<string, AttributeValue>, name: string): number | undefined {
  const value = Number(item[name]?.N);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parseState(item: Record<string, AttributeValue>): FleetState {
  const instanceId = str(item, 'InstanceId');
  const owner = str(item, 'Owner');
  const fence = num(item, 'Fence');
  const claimExpiresAt = num(item, 'ClaimExpiresAt');
  const phase = str(item, 'Phase') as FleetPhase;
  if (!instanceId || !owner || fence === undefined || claimExpiresAt === undefined || !phase) {
    throw new Error('invalid fleet claim row');
  }
  return {
    instanceId,
    owner,
    fence,
    claimExpiresAt,
    phase,
    teeAddress: str(item, 'TeeAddress'),
    identityFingerprint: str(item, 'IdentityFingerprint'),
    bootGeneration: str(item, 'BootGeneration'),
    releaseId: str(item, 'ReleaseId'),
    phaseUpdatedAt: num(item, 'PhaseUpdatedAt'),
    drainDeadlineAt: num(item, 'DrainDeadlineAt'),
    lastProbeAt: num(item, 'LastProbeAt'),
    lastError: str(item, 'LastError'),
  };
}

/** The claim row is also the current per-instance generation checked by RegistryWriter. */
export class FleetStore {
  constructor(
    private readonly db: DynamoDBClient,
    private readonly claimTable: string,
    private readonly jobTable: string,
    private readonly now: () => number = Date.now,
  ) {}

  private key(instanceId: string) {
    return { InstanceId: { S: instanceId } };
  }

  private guard(state: FleetState) {
    return {
      TableName: this.claimTable,
      Key: this.key(state.instanceId),
      ConditionExpression: '#owner = :owner AND Fence = :fence AND ClaimExpiresAt > :now',
      ExpressionAttributeNames: { '#owner': 'Owner' },
      ExpressionAttributeValues: {
        ':owner': { S: state.owner },
        ':fence': { N: String(state.fence) },
        ':now': { N: String(this.now()) },
      },
    };
  }

  async acquire(instanceId: string, owner: string, leaseMs: number): Promise<FleetState | undefined> {
    if (!/^i-[0-9a-f]+$/.test(instanceId) || !owner || leaseMs < 10_000) throw new Error('invalid fleet claim');
    const now = this.now();
    try {
      const result = await this.db.send(
        new UpdateItemCommand({
          TableName: this.claimTable,
          Key: this.key(instanceId),
          UpdateExpression:
            'SET #owner = :owner, ClaimExpiresAt = :expires, Phase = if_not_exists(Phase, :new), PhaseUpdatedAt = if_not_exists(PhaseUpdatedAt, :now) ADD Fence :one',
          ConditionExpression: 'attribute_not_exists(#owner) OR ClaimExpiresAt <= :now OR #owner = :owner',
          ExpressionAttributeNames: { '#owner': 'Owner' },
          ExpressionAttributeValues: {
            ':owner': { S: owner },
            ':expires': { N: String(now + leaseMs) },
            ':now': { N: String(now) },
            ':new': { S: 'NEW' },
            ':one': { N: '1' },
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return parseState(result.Attributes!);
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return undefined;
      throw error;
    }
  }

  async heartbeat(state: FleetState, leaseMs: number): Promise<FleetState> {
    const result = await this.db.send(
      new UpdateItemCommand({
        TableName: this.claimTable,
        Key: this.key(state.instanceId),
        UpdateExpression: 'SET ClaimExpiresAt = :expires',
        ConditionExpression: this.guard(state).ConditionExpression,
        ExpressionAttributeNames: this.guard(state).ExpressionAttributeNames,
        ExpressionAttributeValues: {
          ...this.guard(state).ExpressionAttributeValues,
          ':expires': { N: String(this.now() + leaseMs) },
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return parseState(result.Attributes!);
  }

  async get(instanceId: string): Promise<FleetState | undefined> {
    const result = await this.db.send(
      new GetItemCommand({
        TableName: this.claimTable,
        Key: this.key(instanceId),
        ConsistentRead: true,
      }),
    );
    return result.Item ? parseState(result.Item) : undefined;
  }

  async list(): Promise<FleetState[]> {
    const rows: FleetState[] = [];
    let cursor: Record<string, AttributeValue> | undefined;
    do {
      const page = await this.db.send(new ScanCommand({ TableName: this.claimTable, ExclusiveStartKey: cursor }));
      for (const item of page.Items ?? []) rows.push(parseState(item));
      cursor = page.LastEvaluatedKey;
    } while (cursor);
    return rows;
  }

  async setIdentity(
    state: FleetState,
    teeAddress: string,
    releaseId: string,
    fingerprint: string,
  ): Promise<FleetState> {
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('invalid attested identity fingerprint');
    const generation =
      state.teeAddress?.toLowerCase() === teeAddress.toLowerCase() &&
      state.identityFingerprint === fingerprint &&
      state.releaseId === releaseId &&
      state.bootGeneration
        ? state.bootGeneration
        : randomUUID();
    const result = await this.db.send(
      new UpdateItemCommand({
        TableName: this.claimTable,
        Key: this.key(state.instanceId),
        UpdateExpression:
          'SET TeeAddress = :tee, IdentityFingerprint = :fingerprint, BootGeneration = :generation, ReleaseId = :release, Phase = :phase, PhaseUpdatedAt = :now REMOVE DrainDeadlineAt, LastError',
        ConditionExpression: this.guard(state).ConditionExpression,
        ExpressionAttributeNames: this.guard(state).ExpressionAttributeNames,
        ExpressionAttributeValues: {
          ...this.guard(state).ExpressionAttributeValues,
          ':tee': { S: teeAddress.toLowerCase() },
          ':generation': { S: generation },
          ':fingerprint': { S: fingerprint },
          ':release': { S: releaseId },
          ':phase': { S: 'REGISTERING' },
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return parseState(result.Attributes!);
  }

  async setPhase(
    state: FleetState,
    phase: FleetPhase,
    fields: {
      drainDeadlineAt?: number;
      lastProbeAt?: number;
      lastError?: string;
    } = {},
  ): Promise<FleetState> {
    const set = ['Phase = :phase', 'PhaseUpdatedAt = :updated'];
    const values: Record<string, AttributeValue> = {
      ...this.guard(state).ExpressionAttributeValues,
      ':phase': { S: phase },
      ':updated': { N: String(this.now()) },
    };
    if (fields.drainDeadlineAt !== undefined) {
      set.push('DrainDeadlineAt = :deadline');
      values[':deadline'] = { N: String(fields.drainDeadlineAt) };
    }
    if (fields.lastProbeAt !== undefined) {
      set.push('LastProbeAt = :probe');
      values[':probe'] = { N: String(fields.lastProbeAt) };
    }
    if (fields.lastError !== undefined) {
      set.push('LastError = :error');
      values[':error'] = { S: fields.lastError.slice(0, 512) };
    }
    const result = await this.db.send(
      new UpdateItemCommand({
        TableName: this.claimTable,
        Key: this.key(state.instanceId),
        UpdateExpression: `SET ${set.join(', ')}`,
        ConditionExpression: this.guard(state).ConditionExpression,
        ExpressionAttributeNames: this.guard(state).ExpressionAttributeNames,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }),
    );
    return parseState(result.Attributes!);
  }

  /** Every registrar journal write is guarded by the same live claim used for registry mutations. */
  jobStore(state: FleetState): JobStore {
    return {
      load: async (instanceId, teeAddress) => {
        if (instanceId !== state.instanceId) throw new Error('job instance differs from claim');
        const result = await this.db.send(
          new GetItemCommand({
            TableName: this.jobTable,
            Key: { ...this.key(instanceId), TeeAddress: { S: teeAddress.toLowerCase() } },
            ConsistentRead: true,
          }),
        );
        return result.Item ? (JSON.parse(result.Item.RecordJson!.S!) as JobRecord) : undefined;
      },
      save: async record => {
        if (record.instanceId !== state.instanceId || record.teeAddress.toLowerCase() !== state.teeAddress) {
          throw new Error('job identity differs from current claim');
        }
        await this.db.send(
          new TransactWriteItemsCommand({
            TransactItems: [
              { ConditionCheck: this.guard(state) },
              {
                Put: {
                  TableName: this.jobTable,
                  Item: {
                    ...this.key(record.instanceId),
                    TeeAddress: { S: record.teeAddress.toLowerCase() },
                    RecordJson: { S: JSON.stringify(record) },
                    UpdatedAt: { S: record.updatedAt },
                  },
                },
              },
            ],
          }),
        );
      },
    };
  }
}
