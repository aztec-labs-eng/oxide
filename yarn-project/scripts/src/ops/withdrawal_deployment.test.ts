import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';

import { describe, expect, it } from '@jest/globals';

import {
  type WithdrawalDeployment,
  assertPortalTakesNoFundingCut,
  assertStablecoinWithdrawalExecutorBinding,
  loadWithdrawalDeployment,
} from './withdrawal_deployment.js';

const PORTAL = `0x${'11'.repeat(20)}`;
const TOKEN = `0x${'22'.repeat(20)}`;
const EXECUTOR = `0x${'33'.repeat(20)}`;
const L2_TOKEN = `0x${'00'.repeat(31)}44`;

const TUPLE = {
  PORTAL_ADDRESS: PORTAL,
  TOKEN_ADDRESS: TOKEN,
  L2_TOKEN_ADDRESS: L2_TOKEN,
  PLAIN_WITHDRAWAL_EXECUTOR_ADDRESS: EXECUTOR,
};

/** Run `fn` with `values` applied to `process.env` (an `undefined` value unsets the variable), then restore. */
function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
  apply(values);
  try {
    return fn();
  } finally {
    apply(saved);
  }
}

function deployment(): WithdrawalDeployment {
  return {
    portal: EthAddress.fromString(PORTAL),
    token: EthAddress.fromString(TOKEN),
    l2Token: AztecAddress.fromStringUnsafe(L2_TOKEN),
    executor: EthAddress.fromString(EXECUTOR),
  };
}

function client(...values: string[]) {
  let index = 0;
  return { readContract: () => Promise.resolve(values[index++]) };
}

describe('withdrawal deployment', () => {
  it('reads the tuple from the environment', () => {
    const loaded = withEnv(TUPLE, loadWithdrawalDeployment);
    expect(loaded.portal.toString()).toBe(PORTAL);
    expect(loaded.token.toString()).toBe(TOKEN);
    expect(loaded.l2Token.toString()).toBe(L2_TOKEN);
    expect(loaded.executor.toString()).toBe(EXECUTOR);
  });

  it('names the executor variable when it is missing', () => {
    expect(() => withEnv({ ...TUPLE, PLAIN_WITHDRAWAL_EXECUTOR_ADDRESS: undefined }, loadWithdrawalDeployment)).toThrow(
      /PLAIN_WITHDRAWAL_EXECUTOR_ADDRESS/,
    );
  });

  it('rejects an executor bound to another Portal', async () => {
    await expect(
      assertStablecoinWithdrawalExecutorBinding(client(`0x${'aa'.repeat(20)}`, TOKEN) as never, deployment()),
    ).rejects.toThrow(/does not match/);
  });

  it('rejects an executor bound to another token', async () => {
    await expect(
      assertStablecoinWithdrawalExecutorBinding(client(PORTAL, `0x${'aa'.repeat(20)}`) as never, deployment()),
    ).rejects.toThrow(/does not match/);
  });

  it('rejects a Portal that takes a funding cut', async () => {
    const cutClient = { readContract: () => Promise.resolve(10n ** 17n) };
    await expect(assertPortalTakesNoFundingCut(cutClient as never, deployment())).rejects.toThrow(/funding cut/);
  });

  it('accepts a Portal with a zero cut or without the getter', async () => {
    const zeroCut = { readContract: () => Promise.resolve(0n) };
    const noGetter = { readContract: () => Promise.reject(new Error('execution reverted')) };
    await expect(assertPortalTakesNoFundingCut(zeroCut as never, deployment())).resolves.toBeUndefined();
    await expect(assertPortalTakesNoFundingCut(noGetter as never, deployment())).resolves.toBeUndefined();
  });
});
