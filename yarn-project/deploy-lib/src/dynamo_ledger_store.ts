import { DeleteItemCommand, DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';

import { cliCredentialProvider } from './credentials.js';
import { environmentFor } from './environment_config.js';
import type { LedgerScope, LedgerStore } from './ledger.js';

/** The per-env deploy-ledger table, created by the world pre root. */
export function deployLedgerTable(env: string): string {
  return `oxide-deploy-ledger-${env}`;
}

/**
 * DynamoDB-backed ledger store. One table per env holds both scopes; the partition key is
 * `<scope>#<version|env>#<task>`. The conditional put is the reason this store is DynamoDB and not SSM:
 * a claim needs a real compare-and-swap, which SSM parameters cannot provide.
 */
export class DynamoLedgerStore implements LedgerStore {
  constructor(
    private readonly ddb: DynamoDBClient,
    private readonly table: string,
    /** `<scope>#<version|env>`, e.g. `version#v3` or `resolver#staging`. */
    private readonly taskKeyPrefix: string,
  ) {}

  /** Build a store with real AWS clients, matching the ambient-credential model of the deploy states. */
  static forScope(scope: LedgerScope, env: string, scopeId: string): DynamoLedgerStore {
    const ddb = new DynamoDBClient({ region: environmentFor(env).aws.region, credentials: cliCredentialProvider() });
    return new DynamoLedgerStore(ddb, deployLedgerTable(env), `${scope}#${scopeId}`);
  }

  async getParam(task: string): Promise<string | undefined> {
    const res = await this.ddb.send(
      new GetItemCommand({ TableName: this.table, Key: this.taskKey(task), ConsistentRead: true }),
    );
    return res.Item?.Body?.S;
  }

  async putParam(task: string, value: string): Promise<void> {
    await this.ddb.send(new PutItemCommand({ TableName: this.table, Item: this.item(task, value) }));
  }

  async putParamIf(task: string, value: string, expectedPriorRunId: string | undefined): Promise<boolean> {
    try {
      await this.ddb.send(
        new PutItemCommand({
          TableName: this.table,
          Item: this.item(task, value),
          ...(expectedPriorRunId === undefined
            ? { ConditionExpression: 'attribute_not_exists(TaskKey)' }
            : {
                ConditionExpression: 'RunId = :prior',
                ExpressionAttributeValues: { ':prior': { S: expectedPriorRunId } },
              }),
        }),
      );
      return true;
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        return false;
      }
      throw err;
    }
  }

  async deleteParam(task: string): Promise<boolean> {
    const res = await this.ddb.send(
      new DeleteItemCommand({ TableName: this.table, Key: this.taskKey(task), ReturnValues: 'ALL_OLD' }),
    );
    return res.Attributes !== undefined;
  }

  private taskKey(task: string): { TaskKey: { S: string } } {
    return { TaskKey: { S: `${this.taskKeyPrefix}#${task}` } };
  }

  /** RunId is duplicated out of the JSON body into its own attribute so conditional puts can target it. */
  private item(task: string, value: string): Record<string, { S: string }> {
    const runId = (JSON.parse(value) as { runId?: string }).runId;
    return { ...this.taskKey(task), Body: { S: value }, ...(runId ? { RunId: { S: runId } } : {}) };
  }
}
