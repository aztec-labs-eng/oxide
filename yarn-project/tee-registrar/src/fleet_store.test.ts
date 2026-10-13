import { type DynamoDBClient, TransactWriteItemsCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import assert from 'node:assert/strict';
import test from 'node:test';

import { type FleetState, FleetStore } from './fleet_store.js';

const state: FleetState = {
  instanceId: 'i-abc123',
  owner: 'worker-one',
  fence: 9,
  claimExpiresAt: 1_090_000,
  phase: 'REGISTERING',
  teeAddress: `0x${'a'.repeat(40)}`,
  identityFingerprint: 'a'.repeat(64),
  bootGeneration: '11111111-1111-4111-8111-111111111111',
  releaseId: 'release-one',
};

test('claim acquisition aliases DynamoDB reserved Owner attribute', async () => {
  const commands: UpdateItemCommand[] = [];
  const db = {
    send: async (command: UpdateItemCommand) => {
      commands.push(command);
      return {
        Attributes: {
          InstanceId: { S: state.instanceId },
          Owner: { S: state.owner },
          Fence: { N: '1' },
          ClaimExpiresAt: { N: '1090000' },
          Phase: { S: 'NEW' },
        },
      };
    },
  };
  const store = new FleetStore(db as unknown as DynamoDBClient, 'claims', 'jobs', () => 1_000_000);
  await store.acquire(state.instanceId, state.owner, 90_000);
  assert.equal(commands[0].input.ExpressionAttributeNames?.['#owner'], 'Owner');
  assert.match(commands[0].input.ConditionExpression!, /attribute_not_exists\(#owner\)/);
  assert.match(commands[0].input.UpdateExpression!, /SET #owner = :owner/);
});

test('boot generation survives same attested key and changes with a new key', async () => {
  const commands: UpdateItemCommand[] = [];
  const db = {
    send: async (command: UpdateItemCommand) => {
      commands.push(command);
      return {
        Attributes: {
          InstanceId: { S: state.instanceId },
          Owner: { S: state.owner },
          Fence: { N: '9' },
          ClaimExpiresAt: { N: '1090000' },
          Phase: { S: 'REGISTERING' },
          TeeAddress: command.input.ExpressionAttributeValues?.[':tee'],
          IdentityFingerprint: command.input.ExpressionAttributeValues?.[':fingerprint'],
          BootGeneration: command.input.ExpressionAttributeValues?.[':generation'],
          ReleaseId: { S: 'release-one' },
        },
      };
    },
  };
  const store = new FleetStore(db as unknown as DynamoDBClient, 'claims', 'jobs', () => 1_000_000);
  const same = await store.setIdentity(state, state.teeAddress!, 'release-one', state.identityFingerprint!);
  assert.equal(same.bootGeneration, state.bootGeneration);
  const changed = await store.setIdentity(state, `0x${'b'.repeat(40)}`, 'release-one', 'b'.repeat(64));
  assert.notEqual(changed.bootGeneration, state.bootGeneration);
  assert.match(changed.bootGeneration!, /^[0-9a-f-]{36}$/);
  assert.match(commands[1].input.ConditionExpression!, /Fence = :fence/);
});

test('registrar journal write is atomically guarded by the live worker claim', async () => {
  const commands: TransactWriteItemsCommand[] = [];
  const db = {
    send: async (command: TransactWriteItemsCommand) => {
      commands.push(command);
      return {};
    },
  };
  const store = new FleetStore(db as unknown as DynamoDBClient, 'claims', 'jobs', () => 1_000_000);
  await store.jobStore(state).save({
    schemaVersion: 1,
    instanceId: state.instanceId,
    releaseId: 'release-one',
    hostReleaseSha256: 'a'.repeat(64),
    teeAddress: state.teeAddress!,
    phase: 'verified',
    updatedAt: '2026-09-26T00:00:00Z',
  });
  const actions = commands[0].input.TransactItems;
  assert.equal(actions?.[0].ConditionCheck?.TableName, 'claims');
  assert.match(actions?.[0].ConditionCheck?.ConditionExpression!, /ClaimExpiresAt > :now/);
  assert.equal(actions?.[0].ConditionCheck?.ExpressionAttributeValues?.[':fence']?.N, '9');
  assert.equal(actions?.[1].Put?.TableName, 'jobs');
});
