import { describe, expect, it } from '@jest/globals';

import { manifestPortals, parseProbeAccount } from './config.js';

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

  it('rejects an unknown deposit kind', () => {
    const bad = { ...account, deposits: [{ portal: BRIDGE.portal, kind: 'consumed' }] };
    expect(() => parseProbeAccount(JSON.stringify(bad))).toThrow('Unknown deposit kind consumed');
  });
});
