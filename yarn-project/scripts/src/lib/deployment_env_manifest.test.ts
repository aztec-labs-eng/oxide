import { describe, expect, it } from '@jest/globals';

import { loadValidator, validateDeploymentEntry, zeroShared } from './deployment_env_manifest.js';

const ADDRESS = `0x${'11'.repeat(20)}`;
const L2_ADDRESS = `0x${'22'.repeat(32)}`;
const SHA = 'a'.repeat(64);

function entry() {
  return {
    version: 'v9',
    gitSha: 'b'.repeat(40),
    timestamp: '2026-08-30T00:00:00.000Z',
    portal: ADDRESS,
    depositGateway: ADDRESS,
    depositSubsidyManager: ADDRESS,
    withdrawalSubsidyManager: ADDRESS,
    l2Token: L2_ADDRESS,
    l2SipaBroadcaster: L2_ADDRESS,
    frozenNotesRefundVerifier: ADDRESS,
    frozenDepositRefundVerifier: ADDRESS,
    unprocessedDepositRefundVerifier: ADDRESS,
    pcr0: 'c'.repeat(96),
    enclaveUrl: 'https://tee.example',
    rollupVersion: '1',
    frozenNotesRefundVkSha256: SHA,
    frozenDepositRefundVkSha256: SHA,
    unprocessedDepositRefundVkSha256: SHA,
  };
}

describe('deployment environment manifest', () => {
  it('accepts unchanged current entries before plain withdrawal executors', () => {
    const legacyCurrent = { ...entry(), version: 'v8' };
    const current = { ...entry(), plainWithdrawalExecutor: ADDRESS };
    const validate = loadValidator();
    expect(
      validate({
        schemaVersion: '3',
        shared: zeroShared(),
        versions: { v8: { current: legacyCurrent, history: [] }, v9: { current, history: [] } },
      }),
    ).toBe(true);
  });

  it('requires a plain withdrawal executor before publication', () => {
    const validate = loadValidator();
    expect(() => validateDeploymentEntry(validate, entry())).toThrow(
      'Input entry requires a non-zero plain withdrawal executor.',
    );
    expect(() =>
      validateDeploymentEntry(validate, { ...entry(), plainWithdrawalExecutor: '0x' + '00'.repeat(20) }),
    ).toThrow('Input entry requires a non-zero plain withdrawal executor.');
    expect(() => validateDeploymentEntry(validate, { ...entry(), plainWithdrawalExecutor: ADDRESS })).not.toThrow();
  });
});
