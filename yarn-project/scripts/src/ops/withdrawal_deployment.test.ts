import { describe, expect, it } from '@jest/globals';

import { assertPlainWithdrawalExecutorBinding, loadWithdrawalDeployment } from './withdrawal_deployment.js';

const PORTAL = `0x${'11'.repeat(20)}`;
const TOKEN = `0x${'22'.repeat(20)}`;
const EXECUTOR = `0x${'33'.repeat(20)}`;
const L2_TOKEN = `0x${'00'.repeat(31)}44`;

function state() {
  return {
    getPortal: () => Promise.resolve(PORTAL),
    getL2Token: () => Promise.resolve(L2_TOKEN),
    getPlainWithdrawalExecutor: () => Promise.resolve(EXECUTOR),
    token: () => Promise.resolve(TOKEN),
  };
}

function client(...values: string[]) {
  let index = 0;
  return { readContract: () => Promise.resolve(values[index++]) };
}

describe('withdrawal deployment', () => {
  it('rejects an executor bound to another Portal', async () => {
    const deployment = await loadWithdrawalDeployment(state());
    await expect(
      assertPlainWithdrawalExecutorBinding(client(`0x${'aa'.repeat(20)}`, TOKEN) as never, deployment),
    ).rejects.toThrow(/does not match/);
  });

  it('rejects an executor bound to another token', async () => {
    const deployment = await loadWithdrawalDeployment(state());
    await expect(
      assertPlainWithdrawalExecutorBinding(client(PORTAL, `0x${'aa'.repeat(20)}`) as never, deployment),
    ).rejects.toThrow(/does not match/);
  });
});
