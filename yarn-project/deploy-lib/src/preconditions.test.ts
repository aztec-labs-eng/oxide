import { describe, expect, it } from '@jest/globals';

import { type Precondition, evaluatePreconditions, formatPreconditionResults } from './preconditions.js';

const passing = (name: string, producedBy?: string): Precondition => ({
  name,
  producedBy,
  check: () => Promise.resolve(undefined),
});
const failing = (name: string, reason: string, producedBy?: string): Precondition => ({
  name,
  producedBy,
  check: () => Promise.resolve(reason),
});

describe('evaluatePreconditions', () => {
  it('reports every failure rather than stopping at the first', async () => {
    const results = await evaluatePreconditions(
      [
        { step: '01-l1', preconditions: [failing('chain-id', 'wrong RPC'), failing('funded', 'zero balance')] },
        { step: '02-l2', preconditions: [passing('pin')] },
      ],
      ['01-l1', '02-l2'],
    );

    expect(results.filter(r => r.status === 'failed').map(r => r.name)).toEqual(['chain-id', 'funded']);
    expect(results.filter(r => r.status === 'ok').map(r => r.name)).toEqual(['pin']);
  });

  it('skips a condition whose producer runs in the same selection', async () => {
    const [result] = await evaluatePreconditions(
      [{ step: '02-l2', preconditions: [failing('portal', 'no portal', '01-l1')] }],
      ['01-l1', '02-l2'],
    );

    expect(result.status).toBe('skipped');
    expect(result.detail).toBe('produced by 01-l1');
  });

  it('evaluates that same condition when its producer is not selected', async () => {
    const [result] = await evaluatePreconditions(
      [{ step: '02-l2', preconditions: [failing('portal', 'no portal', '01-l1')] }],
      ['02-l2'],
    );

    expect(result.status).toBe('failed');
    expect(result.detail).toBe('no portal');
  });

  it('reports an unmet advisory condition as a warning, not a failure', async () => {
    const results = await evaluatePreconditions(
      [
        {
          step: 'relayer',
          preconditions: [
            { name: 'signer-funded', severity: 'advisory', check: () => Promise.resolve('unfunded') },
            failing('signer-seeded', 'no signer'),
          ],
        },
      ],
      ['relayer'],
    );

    expect(results.find(r => r.name === 'signer-funded')).toMatchObject({ status: 'warn', detail: 'unfunded' });
    expect(results.find(r => r.name === 'signer-seeded')?.status).toBe('failed');
  });

  it('turns a throwing check into a failure so it cannot hide the others', async () => {
    const results = await evaluatePreconditions(
      [
        {
          step: '04-register',
          preconditions: [{ name: 'boom', check: () => Promise.reject(new Error('SSM unreachable')) }, passing('fine')],
        },
      ],
      ['04-register'],
    );

    expect(results.find(r => r.name === 'boom')).toMatchObject({ status: 'failed', detail: 'SSM unreachable' });
    expect(results.find(r => r.name === 'fine')?.status).toBe('ok');
  });
});

describe('formatPreconditionResults', () => {
  it('puts failures first and pads the step column', () => {
    const lines = formatPreconditionResults([
      { step: '02-l2', name: 'pin', status: 'ok' },
      { step: '01-l1', name: 'funded', status: 'failed', detail: 'zero balance' },
      { step: '03-enclave-fleet', name: 'tuple', status: 'skipped', detail: 'produced by 02-l2' },
    ]);

    expect(lines[0]).toBe('  FAIL  01-l1             funded — zero balance');
    expect(lines[1]).toBe('  skip  03-enclave-fleet  tuple — produced by 02-l2');
    expect(lines[2]).toBe('  ok    02-l2             pin');
  });
});
