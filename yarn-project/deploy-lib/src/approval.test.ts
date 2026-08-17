import { describe, expect, it } from '@jest/globals';

import { approvalFor, approve, confirmPhrase } from './approval.js';

/** Runs `fn` with stdin claiming to be, or not to be, a terminal. */
async function withTty<T>(isTTY: boolean, fn: () => Promise<T>): Promise<T> {
  const original = process.stdin.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: original, configurable: true });
  }
}

describe('approvalFor', () => {
  it('has prod ask a human and the disposable envs approve themselves', () => {
    expect(approvalFor('prod')).toBe('human');
    expect(approvalFor('dev')).toBe('auto');
    expect(approvalFor('staging')).toBe('auto');
  });
});

describe('approve', () => {
  it('asks nothing on an env that approves itself, terminal or not', async () => {
    await expect(withTty(false, () => approve('dev', { question: 'q', phrase: 'v1' }))).resolves.toBeUndefined();
  });

  it('takes --yes in place of the prompt', async () => {
    await expect(
      withTty(false, () => approve('prod', { yes: true, question: 'q', phrase: 'v1' })),
    ).resolves.toBeUndefined();
  });

  it('fails closed on prod with no terminal and no --yes, rather than proceeding unasked', async () => {
    await expect(withTty(false, () => approve('prod', { question: 'Deploy?', phrase: 'v1' }))).rejects.toThrow(
      /needs a terminal/,
    );
  });
});

describe('confirmPhrase', () => {
  it('refuses without a terminal instead of skipping the question', async () => {
    await expect(withTty(false, () => confirmPhrase('Tear down?', 'v1'))).rejects.toThrow(/needs a terminal/);
  });
});
