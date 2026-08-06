import { ConditionalCheckFailedException, type DynamoDBClient, type UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { ByteBudget } from './byte_budget.js';

const TABLE = 'budget-table';
const WINDOW_MS = 3_600_000;
const BUDGET = 1000;
const IP = '203.0.113.7';

/** now = start of window 300000 plus 15 minutes, so retry-after math has a non-trivial remainder. */
const NOW_MS = 300_000 * WINDOW_MS + 900_000;
const WINDOW = 300_000;
const KEY = `${IP}#${WINDOW}`;

function conditionalFailure(usedBytes?: number): ConditionalCheckFailedException {
  return new ConditionalCheckFailedException({
    $metadata: {},
    message: 'The conditional request failed',
    Item: usedBytes === undefined ? undefined : { UsedBytes: { N: String(usedBytes) } },
  });
}

/** Answers each UpdateItem with `replies[n]`, holding at the last entry, and records every input. */
class FakeDynamo {
  readonly inputs: NonNullable<UpdateItemCommand['input']>[] = [];

  constructor(private readonly replies: (Error | 'ok')[] = ['ok']) {}

  send(command: UpdateItemCommand): Promise<object> {
    this.inputs.push(command.input);
    const reply = this.replies[Math.min(this.inputs.length - 1, this.replies.length - 1)];
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve({});
  }
}

function budgetOver(fake: FakeDynamo, { budget = BUDGET, nowMs = NOW_MS } = {}): ByteBudget {
  return new ByteBudget(fake as unknown as DynamoDBClient, TABLE, budget, WINDOW_MS, () => nowMs);
}

// Failure paths log by design; keep the suite output readable.
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('reserve', () => {
  it('debits the declared size with the headroom condition on the (ip, window) item', async () => {
    const fake = new FakeDynamo();
    const result = await budgetOver(fake).reserve(IP, 300);

    expect(result.allowed).toBe(true);
    expect(fake.inputs).toHaveLength(1);
    const input = fake.inputs[0];
    expect(input.TableName).toBe(TABLE);
    expect(input.Key).toEqual({ IpWindow: { S: KEY } });
    expect(input.ConditionExpression).toBe('attribute_not_exists(UsedBytes) OR UsedBytes <= :headroom');
    expect(input.ExpressionAttributeValues).toEqual({
      ':bytes': { N: '300' },
      ':headroom': { N: String(BUDGET - 300) },
      ':expiry': { N: String(((WINDOW + 2) * WINDOW_MS) / 1000) },
    });
  });

  it('refuses a request larger than the whole budget without a write', async () => {
    const fake = new FakeDynamo();
    const result = await budgetOver(fake).reserve(IP, BUDGET + 1);

    expect(result).toEqual({ allowed: false, retryAfterSeconds: 2700 });
    expect(fake.inputs).toHaveLength(0);
  });

  it('applies a re-tuned limit to the next reserve', async () => {
    const fake = new FakeDynamo();
    const b = budgetOver(fake, { budget: 100 });

    expect((await b.reserve(IP, 200)).allowed).toBe(false);
    b.setLimitBytes(1000);
    expect((await b.reserve(IP, 200)).allowed).toBe(true);
  });

  it('refuses on a conditional failure with the seconds until the window turns', async () => {
    const fake = new FakeDynamo([conditionalFailure(BUDGET)]);
    const result = await budgetOver(fake).reserve(IP, 300);

    // 45 minutes of the hour window remain.
    expect(result).toEqual({ allowed: false, retryAfterSeconds: 2700 });
  });

  it('fails open on any store error that is not a conditional failure', async () => {
    const fake = new FakeDynamo([new Error('connect ETIMEDOUT')]);
    const result = await budgetOver(fake).reserve(IP, 300);

    expect(result.allowed).toBe(true);
    if (result.allowed) {
      result.settle(0); // The fail-open settle is a no-op, not a write against a never-reserved item.
    }
    expect(fake.inputs).toHaveLength(1);
  });
});

describe('deny cache', () => {
  it('refuses what cannot fit the cached headroom locally, still asks Dynamo for what can', async () => {
    const fake = new FakeDynamo([conditionalFailure(900), 'ok']);
    const b = budgetOver(fake);

    expect((await b.reserve(IP, 300)).allowed).toBe(false); // used 900 of 1000 → headroom 100 cached
    expect((await b.reserve(IP, 200)).allowed).toBe(false); // over the cached headroom: no write
    expect(fake.inputs).toHaveLength(1);
    expect((await b.reserve(IP, 100)).allowed).toBe(true); // fits: authoritative check runs
    expect(fake.inputs).toHaveLength(2);
  });

  it('forgets an entry once its window has passed', async () => {
    const fake = new FakeDynamo([conditionalFailure(BUDGET), 'ok']);
    let nowMs = NOW_MS;
    const b = new ByteBudget(fake as unknown as DynamoDBClient, TABLE, BUDGET, WINDOW_MS, () => nowMs);

    expect((await b.reserve(IP, 300)).allowed).toBe(false);
    nowMs += WINDOW_MS;
    expect((await b.reserve(IP, 300)).allowed).toBe(true);
    expect(fake.inputs[1].Key).toEqual({ IpWindow: { S: `${IP}#${WINDOW + 1}` } });
  });
});

describe('settle', () => {
  async function reserveThen(fake: FakeDynamo, nowMs: () => number): Promise<(n: number) => void> {
    const b = new ByteBudget(fake as unknown as DynamoDBClient, TABLE, BUDGET, WINDOW_MS, nowMs);
    const result = await b.reserve(IP, 300);
    if (!result.allowed) {
      throw new Error('expected the reserve to be admitted');
    }
    return result.settle;
  }

  it('skips the write when the streamed count matches the reservation', async () => {
    const fake = new FakeDynamo();
    (await reserveThen(fake, () => NOW_MS))(300);

    expect(fake.inputs).toHaveLength(1);
  });

  it('refunds an aborted body to the window the reserve debited, even after the clock crosses it', async () => {
    const fake = new FakeDynamo();
    let nowMs = NOW_MS;
    const settle = await reserveThen(fake, () => nowMs);

    nowMs += WINDOW_MS; // the 190s router timeout can never really cross an hour, but the key must not move
    settle(120);
    await new Promise(resolve => setImmediate(resolve));

    expect(fake.inputs).toHaveLength(2);
    expect(fake.inputs[1].Key).toEqual({ IpWindow: { S: KEY } });
    expect(fake.inputs[1].UpdateExpression).toBe(
      'ADD UsedBytes :delta SET ExpiresAt = if_not_exists(ExpiresAt, :expiry)',
    );
    expect(fake.inputs[1].ExpressionAttributeValues).toEqual({
      ':delta': { N: '-180' },
      ':expiry': { N: String(((WINDOW + 2) * WINDOW_MS) / 1000) },
    });
  });
});
