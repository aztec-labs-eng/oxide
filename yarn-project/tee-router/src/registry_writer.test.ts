import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type DynamoDBClient, TransactWriteItemsCommand,
} from '@aws-sdk/client-dynamodb';

import { RegistryWriter } from './registry_writer.js';

const identity = {
  teeAddress: `0x${'a'.repeat(40)}`,
  instanceId: 'i-123abc',
  bootGeneration: '11111111-1111-4111-8111-111111111111',
};
const admission = { ...identity, releaseId: 'release-one', ip: '10.82.20.5', port: 3000 };
const claim = { owner: 'worker-1', fence: 7 };

class CaptureDynamo {
  commands: TransactWriteItemsCommand[] = [];
  async send(command: TransactWriteItemsCommand) {
    this.commands.push(command);
    return {};
  }
}

test('admission is conditional and writes a bounded lease plus DynamoDB cleanup TTL', async () => {
  const db = new CaptureDynamo();
  const writer = new RegistryWriter(db as unknown as DynamoDBClient, 'registry', 'claims', () => 1_000_000);
  await writer.admit(admission, claim, 30_000);
  const command = db.commands[0];
  assert.ok(command instanceof TransactWriteItemsCommand);
  assert.equal(command.input.TransactItems?.[0].ConditionCheck?.TableName, 'claims');
  assert.match(command.input.TransactItems?.[0].ConditionCheck?.ConditionExpression!, /Fence = :fence/);
  assert.equal(command.input.TransactItems?.[0].ConditionCheck?.ExpressionAttributeNames?.['#owner'], 'Owner');
  const put = command.input.TransactItems?.[1].Put;
  assert.match(put?.ConditionExpression!, /attribute_not_exists\(TeeAddress\)/);
  assert.equal(put?.Item?.LeaseExpiresAt?.N, '1030000');
  assert.equal(put?.Item?.ExpiresAt?.N, '1030');
  assert.equal(put?.Item?.Status?.S, 'READY');
});

test('renewal, drain, and revoke are fenced to the exact instance and boot generation', async () => {
  let now = 1_000_000;
  const db = new CaptureDynamo();
  const writer = new RegistryWriter(db as unknown as DynamoDBClient, 'registry', 'claims', () => now);
  await writer.renewReady(identity, claim, 30_000);
  const renewal = db.commands[0].input.TransactItems?.[1].Update;
  assert.match(renewal?.ConditionExpression!, /BootGeneration = :generation/);
  assert.match(renewal?.ConditionExpression!, /LeaseExpiresAt > :now/);
  const deadline = await writer.drain(identity, claim, 60_000);
  assert.equal(deadline, 1_060_000);
  const drain = db.commands[1].input.TransactItems?.[1].Update;
  assert.equal(drain?.ExpressionAttributeValues?.[':draining']?.S, 'DRAINING');
  now += 15_000;
  await writer.renewDraining(identity, claim, deadline, 60_000);
  const drainingRenewal = db.commands[2].input.TransactItems?.[1].Update;
  assert.equal(drainingRenewal?.ExpressionAttributeValues?.[':expires']?.N, String(deadline));
  assert.match(drainingRenewal?.ConditionExpression!, /DrainDeadlineAt = :deadline/);
  await writer.revoke(identity, claim);
  const revoke = db.commands[3].input.TransactItems?.[1].Delete;
  assert.match(revoke?.ConditionExpression!, /BootGeneration = :generation/);
  now = deadline;
  await assert.rejects(writer.renewDraining(identity, claim, deadline, 30_000), /deadline passed/);
});

test('orphan cleanup checks that the per-instance generation has changed', async () => {
  const db = new CaptureDynamo();
  const writer = new RegistryWriter(db as unknown as DynamoDBClient, 'registry', 'claims');
  await writer.revokeStale(identity);
  const actions = db.commands[0].input.TransactItems;
  assert.match(actions?.[0].ConditionCheck?.ConditionExpression!, /BootGeneration <> :generation/);
  assert.match(actions?.[0].ConditionCheck?.ConditionExpression!, /TeeAddress <> :tee/);
  assert.equal(actions?.[1].Delete?.TableName, 'registry');
  assert.match(actions?.[1].Delete?.ConditionExpression!, /BootGeneration = :generation/);
});
