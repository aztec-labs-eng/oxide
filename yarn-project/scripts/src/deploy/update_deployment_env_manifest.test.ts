import type { VersionDeployment } from '@oxide/deploy-lib/state.js';
import { RELAYER_PROTOCOL, RESOLVER_PROTOCOL } from '@oxide/oxide-lib/manifest_protocols.js';

import { describe, expect, it } from '@jest/globals';

import { deployment, shared } from '../lib/deployment_env_manifest_v4.fixtures.js';
import { composeDeployment, parseManifestMode } from './update_deployment_env_manifest.js';

const NOW = '2026-09-03T21:00:00.000Z';

function tuple(): VersionDeployment {
  const d = deployment('v2', 0x2000);
  return {
    portal: d.portal,
    pool: d.pool,
    depositSubsidyManager: d.depositSubsidyManager,
    withdrawalSubsidyManager: d.withdrawalSubsidyManager,
    l2Token: d.l2Token,
    l2SipaBroadcaster: d.l2SipaBroadcaster,
    frozenNotesRefundVerifier: d.frozenNotesRefundVerifier,
    frozenDepositRefundVerifier: d.frozenDepositRefundVerifier,
    unprocessedDepositRefundVerifier: d.unprocessedDepositRefundVerifier,
    pcr0: d.pcr0,
    enclaveUrl: d.enclaveUrl,
    rollupVersion: d.rollupVersion,
    operationExecutor: d.operationExecutor,
    fpcFunder: d.fpcFunder,
    fpcBeneficiary: d.fpcBeneficiary,
    fpcBeneficiarySalt: d.fpcBeneficiarySalt,
    relayerAddress: '0x00000000000000000000000000000000000000ba',
  };
}

const provenance = {
  protocols: { relayer: RELAYER_PROTOCOL, resolver: RESOLVER_PROTOCOL },
  deploymentEnv: 'staging',
  label: 'v2',
  gitSha: 'a'.repeat(40),
  frozenNotesRefundVkSha256: 'c'.repeat(64),
  frozenDepositRefundVkSha256: 'd'.repeat(64),
  unprocessedDepositRefundVkSha256: 'e'.repeat(64),
  now: NOW,
};

describe('composeDeployment', () => {
  it('maps the tuple, the shared handles and the provenance field for field', () => {
    const entry = composeDeployment({
      tuple: tuple(),
      shared: shared(),
      registrationController: '0x00000000000000000000000000000000000000cc',
      ...provenance,
    });
    expect(entry).toEqual({
      ...deployment('v2', 0x2000),
      relayerAddress: '0x00000000000000000000000000000000000000ba',
      registrationController: '0x00000000000000000000000000000000000000cc',
    });
  });

  it('throws naming the SSM key when a required tuple field is absent', () => {
    for (const [key, param] of [
      ['operationExecutor', 'operation-executor'],
      ['fpcFunder', 'fpc-funder'],
      ['fpcBeneficiary', 'fpc-beneficiary'],
      ['fpcBeneficiarySalt', 'fpc-beneficiary-salt'],
    ] as const) {
      const { [key]: _dropped, ...partial } = tuple();
      expect(() => composeDeployment({ tuple: partial as VersionDeployment, shared: shared(), ...provenance })).toThrow(
        new RegExp(`/oxide/staging/versions/v2/${param}`),
      );
    }
  });
});

describe('parseManifestMode', () => {
  it('defaults to publish and parses each maintenance mode', () => {
    expect(parseManifestMode(['--version', 'v2'])).toEqual({ mode: 'publish', legacy: false });
    expect(parseManifestMode(['--version', 'v2', '--legacy'])).toEqual({ mode: 'publish', legacy: true });
    expect(parseManifestMode(['--backfill', '--label', 'v1', '--label', 'v2'])).toEqual({
      mode: 'backfill',
      labels: ['v1', 'v2'],
    });
    expect(parseManifestMode(['--patch-endpoints'])).toEqual({ mode: 'patch-endpoints' });
    expect(parseManifestMode(['--remove', '0x00000000000000000000000000000000000000A1'])).toEqual({
      mode: 'remove',
      portal: '0x00000000000000000000000000000000000000A1',
    });
  });

  it('refuses a backfill without labels, a remove without a portal, and two modes together', () => {
    expect(() => parseManifestMode(['--backfill'])).toThrow(/--backfill requires --label/);
    expect(() => parseManifestMode(['--remove'])).toThrow(/--remove requires a portal/);
    expect(() => parseManifestMode(['--backfill', '--label', 'v1', '--remove', '0x1'])).toThrow(/one of/);
    expect(() => parseManifestMode(['--legacy', '--remove', '0x1'])).toThrow(/--legacy applies to a publish only/);
  });
});
