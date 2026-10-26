import { describe, expect, it } from '@jest/globals';

import { findDeposit, manifestPortals, parseProbeAccount } from './config.js';

const BRIDGE = {
  portal: '0x1111111111111111111111111111111111111111',
  l2Token: `0x${'2'.repeat(64)}`,
  plainWithdrawalExecutor: '0x3333333333333333333333333333333333333333',
};

describe('manifestPortals', () => {
  it('returns one portal for each bridge of the label', () => {
    const manifest = {
      deployments: [
        { label: 'v4', rollupVersion: '1', enclaveUrl: 'https://old/rpc', bridges: [BRIDGE] },
        { label: 'v5', rollupVersion: '2', enclaveUrl: 'https://tee/rpc', bridges: [BRIDGE, BRIDGE] },
      ],
    };
    const portals = manifestPortals(manifest, 'v5');
    expect(portals).toHaveLength(2);
    expect(portals[0]).toEqual({ label: 'v5', rollupVersion: '2', enclaveUrl: 'https://tee/rpc', ...BRIDGE });
  });

  it('rejects a missing label', () => {
    expect(() => manifestPortals({ deployments: [] }, 'v5')).toThrow('no bridges for label v5');
  });
});

describe('parseProbeAccount', () => {
  const account = {
    secret: `0x${'1'.repeat(64)}`,
    salt: `0x${'2'.repeat(64)}`,
    l1Recipient: BRIDGE.portal,
    deposits: [{ portal: BRIDGE.portal, kind: 'frozen-deposit' }],
  };

  it('accepts a seeded account', () => {
    expect(parseProbeAccount(JSON.stringify(account)).deposits).toHaveLength(1);
  });

  it('accepts an account with no deposits yet', () => {
    const { deposits: _, ...unseeded } = account;
    expect(parseProbeAccount(JSON.stringify(unseeded)).deposits).toEqual([]);
    expect(parseProbeAccount(JSON.stringify({ ...unseeded, deposits: [] })).deposits).toEqual([]);
  });

  it('rejects a bad sender', () => {
    expect(() => parseProbeAccount(JSON.stringify({ ...account, sender: '0x12' }))).toThrow();
  });

  it('rejects an unknown deposit kind', () => {
    const bad = { ...account, deposits: [{ portal: BRIDGE.portal, kind: 'consumed' }] };
    expect(() => parseProbeAccount(JSON.stringify(bad))).toThrow('Unknown deposit kind consumed');
  });
});

describe('findDeposit', () => {
  const other = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const account = parseProbeAccount(
    JSON.stringify({
      secret: `0x${'1'.repeat(64)}`,
      salt: `0x${'2'.repeat(64)}`,
      l1Recipient: other,
      deposits: [
        { portal: BRIDGE.portal, kind: 'frozen-deposit', messageLeafIndex: '1' },
        { portal: other, kind: 'unprocessed-deposit', messageLeafIndex: '2' },
      ],
    }),
  );

  it('matches the portal without case and the kind', () => {
    expect(findDeposit(account, `0x${'A'.repeat(40)}`, 'unprocessed-deposit')?.messageLeafIndex).toBe('2');
    expect(findDeposit(account, BRIDGE.portal, 'frozen-deposit')?.messageLeafIndex).toBe('1');
  });

  it('returns undefined for another kind or portal', () => {
    expect(findDeposit(account, BRIDGE.portal, 'unprocessed-deposit')).toBeUndefined();
    expect(findDeposit(account, other, 'frozen-deposit')).toBeUndefined();
  });

  it('ignores a pending deposit', () => {
    const pending = { ...account, deposits: [{ ...account.deposits[0], pending: true }] };
    expect(findDeposit(pending, BRIDGE.portal, 'frozen-deposit')).toBeUndefined();
  });
});
