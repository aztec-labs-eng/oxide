import { describe, expect, it } from '@jest/globals';

import {
  type DeploymentEntry,
  type EnvManifest,
  type SharedConfig,
  applySharedPatch,
  renderManifest,
  zeroShared,
} from './env_manifest.js';

function entry(version: string, timestamp: string, portal = '0xportal'): DeploymentEntry {
  return {
    version,
    gitSha: 'a'.repeat(40),
    timestamp,
    portal,
    pool: '0xpool',
    depositSubsidyManager: '0xdsm',
    withdrawalSubsidyManager: '0xwsm',
    l2Token: '0xl2',
    l2SipaBroadcaster: '0xbroadcaster',
    frozenNotesRefundVerifier: '0xfn',
    frozenDepositRefundVerifier: '0xfd',
    unprocessedDepositRefundVerifier: '0xud',
    pcr0: 'pcr0',
    enclaveUrl: 'https://enclave/rpc',
    rollupVersion: '42',
    frozenNotesRefundVkSha256: 'b'.repeat(64),
    frozenDepositRefundVkSha256: 'c'.repeat(64),
    unprocessedDepositRefundVkSha256: 'd'.repeat(64),
  };
}

function shared(accountRegistry: string): SharedConfig {
  return { ...zeroShared(), chainId: '1', accountRegistry };
}

function manifest(versions: EnvManifest['versions'] = {}): EnvManifest {
  return { schemaVersion: '3', shared: zeroShared(), versions };
}

describe('renderManifest', () => {
  it('replaces the shared block wholesale so two units cannot drop each other keys', () => {
    const existing = manifest({ v4: { current: entry('v4', '2026-01-01T00:00:00.000Z'), history: [] } });
    const out = renderManifest(existing, shared('0xregistry'));
    expect(out.shared.accountRegistry).toBe('0xregistry');
    expect(out.versions.v4.current.portal).toBe('0xportal');
  });

  it('rolls the prior current into history when a version is re-published', () => {
    const first = entry('v4', '2026-01-01T00:00:00.000Z', '0xold');
    const second = entry('v4', '2026-02-01T00:00:00.000Z', '0xnew');
    const out = renderManifest(manifest({ v4: { current: first, history: [] } }), zeroShared(), second);
    expect(out.versions.v4.current.portal).toBe('0xnew');
    expect(out.versions.v4.history.map(h => h.portal)).toEqual(['0xold']);
  });

  it('does not grow the history when the same entry is re-published', () => {
    const only = entry('v4', '2026-01-01T00:00:00.000Z');
    const out = renderManifest(manifest({ v4: { current: only, history: [] } }), zeroShared(), only);
    expect(out.versions.v4.history).toEqual([]);
  });

  it('leaves every other version untouched, including one whose SSM state is gone', () => {
    const existing = manifest({
      v3: { current: entry('v3', '2025-01-01T00:00:00.000Z'), history: [] },
      v4: { current: entry('v4', '2026-01-01T00:00:00.000Z'), history: [] },
    });
    const out = renderManifest(existing, zeroShared(), entry('v5', '2026-03-01T00:00:00.000Z'));
    expect(Object.keys(out.versions).sort()).toEqual(['v3', 'v4', 'v5']);
    expect(out.versions.v3).toEqual(existing.versions.v3);
  });
});

describe('applySharedPatch', () => {
  it('writes only the keys the partial publisher owns', () => {
    const existing: SharedConfig = { ...shared('0xregistry'), resolverGatewayUrl: 'https://old/{sender}/{data}.json' };
    const out = applySharedPatch(existing, {
      resolverGatewayUrl: 'https://new/{sender}/{data}.json',
      accountServiceUrl: 'https://accounts',
    });
    expect(out.resolverGatewayUrl).toBe('https://new/{sender}/{data}.json');
    expect(out.accountServiceUrl).toBe('https://accounts');
    expect(out.accountRegistry).toBe('0xregistry');
    expect(out.chainId).toBe('1');
  });

  it('carries the protocol keys through untouched, so a partial publisher cannot clear them', () => {
    const existing = shared('0xregistry');
    expect(applySharedPatch(existing, { accountServiceUrl: '' })).toEqual({ ...existing, accountServiceUrl: '' });
  });
});
