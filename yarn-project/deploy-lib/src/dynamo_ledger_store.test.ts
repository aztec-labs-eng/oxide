import type { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { describe, expect, it } from '@jest/globals';

import { DynamoLedgerStore, deployLedgerTable } from './dynamo_ledger_store.js';

interface SentCommand {
  constructor: { name: string };
  input: Record<string, any>;
}

function newStore(reply: (cmd: SentCommand) => unknown = () => ({})): { store: DynamoLedgerStore; sent: SentCommand[] } {
  const sent: SentCommand[] = [];
  const ddb = {
    send: (cmd: SentCommand) => {
      sent.push(cmd);
      return Promise.resolve().then(() => reply(cmd));
    },
  } as unknown as DynamoDBClient;
  return { store: new DynamoLedgerStore(ddb, 'oxide-deploy-ledger-dev', 'version#v3'), sent };
}

const ENTRY = JSON.stringify({ status: 'running', runId: 'run-1' });

describe('DynamoLedgerStore', () => {
  it('derives the per-env table name', () => {
    expect(deployLedgerTable('staging')).toBe('oxide-deploy-ledger-staging');
  });

  it('addresses items as <scope>#<scopeId>#<task> and mirrors runId into its own attribute', async () => {
    const { store, sent } = newStore();
    await store.putParam('deploy-portal', ENTRY);

    const item = (sent[0] as unknown as PutItemCommand).input.Item!;
    expect(item.TaskKey.S).toBe('version#v3#deploy-portal');
    expect(item.Body.S).toBe(ENTRY);
    expect(item.RunId.S).toBe('run-1');
  });

  it('reads with a consistent GetItem and unwraps the body', async () => {
    const { store, sent } = newStore(() => ({ Item: { Body: { S: ENTRY } } }));

    expect(await store.getParam('deploy-portal')).toBe(ENTRY);
    expect(sent[0].input.ConsistentRead).toBe(true);
    expect(sent[0].input.Key.TaskKey.S).toBe('version#v3#deploy-portal');
  });

  it('conditions a first claim on absence and a re-claim on the prior runId', async () => {
    const { store, sent } = newStore();
    await store.putParamIf('deploy-portal', ENTRY, undefined);
    await store.putParamIf('deploy-portal', ENTRY, 'run-0');

    expect(sent[0].input.ConditionExpression).toBe('attribute_not_exists(TaskKey)');
    expect(sent[1].input.ConditionExpression).toBe('RunId = :prior');
    expect(sent[1].input.ExpressionAttributeValues[':prior'].S).toBe('run-0');
  });

  it('reports a failed condition as a lost race, not an error', async () => {
    const failure = Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
    const { store } = newStore(() => {
      throw failure;
    });

    expect(await store.putParamIf('deploy-portal', ENTRY, undefined)).toBe(false);
  });

  it('reports whether a delete removed an existing item', async () => {
    const existed = newStore(() => ({ Attributes: { Body: { S: ENTRY } } }));
    const missing = newStore(() => ({}));

    expect(await existed.store.deleteParam('deploy-portal')).toBe(true);
    expect(await missing.store.deleteParam('deploy-portal')).toBe(false);
  });
});
