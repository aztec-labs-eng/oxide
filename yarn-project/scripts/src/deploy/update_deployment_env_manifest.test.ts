import type { VersionDeployment } from '@oxide/deploy-lib/state.js';

import { describe, expect, it } from '@jest/globals';

import { deployment, shared } from '../lib/deployment_env_manifest.fixtures.js';
import { assertPublishedFactoryBound, composeDeployment, parseManifestMode } from './update_deployment_env_manifest.js';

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
      ['depositSubsidyManager', 'deposit-subsidy-manager'],
      ['withdrawalSubsidyManager', 'withdrawal-subsidy-manager'],
    ] as const) {
      const { [key]: _dropped, ...partial } = tuple();
      expect(() => composeDeployment({ tuple: partial as VersionDeployment, shared: shared(), ...provenance })).toThrow(
        new RegExp(`/oxide/staging/versions/v2/${param}`),
      );
      const zero = { ...tuple(), [key]: '0x0000000000000000000000000000000000000000' };
      expect(() => composeDeployment({ tuple: zero, shared: shared(), ...provenance })).toThrow(
        new RegExp(`/oxide/staging/versions/v2/${param}`),
      );
    }
  });
});

describe('parseManifestMode', () => {
  it('defaults to publish and parses each maintenance mode', () => {
    expect(parseManifestMode(['--version', 'v2'])).toEqual({ mode: 'publish' });
    expect(parseManifestMode(['--patch-endpoints'])).toEqual({ mode: 'patch-endpoints' });
    expect(parseManifestMode(['--remove', '0x00000000000000000000000000000000000000A1'])).toEqual({
      mode: 'remove',
      portal: '0x00000000000000000000000000000000000000A1',
    });
  });

  it('refuses a remove without a portal and two modes together', () => {
    expect(() => parseManifestMode(['--remove'])).toThrow(/--remove requires a portal/);
    expect(() => parseManifestMode(['--patch-endpoints', '--remove', '0x1'])).toThrow(/one of/);
  });
});

describe('assertPublishedFactoryBound', () => {
  const A = '0x00000000000000000000000000000000000000aa';
  const B = '0x00000000000000000000000000000000000000bb';

  it('passes when the burn, the controller and the record name one factory', () => {
    expect(() =>
      assertPublishedFactoryBound({ version: 'v2', published: A, burnFactory: A.toUpperCase(), controllerFactory: A }),
    ).not.toThrow();
  });

  // A republish of a version recorded before the field existed. The controller agreeing proves what the controller
  // deploys, not what the counterfactual ClaimFPC bound, so the publish refuses and names the backfill.
  it('refuses a burn that predates the factory field, even when the controller agrees', () => {
    expect(() => assertPublishedFactoryBound({ version: 'v2', published: A, controllerFactory: A })).toThrow(
      /carries no accountFactory/,
    );
  });

  it('passes a historical republish once the burn carries the factory the controller binds', () => {
    expect(() =>
      assertPublishedFactoryBound({ version: 'v2', published: A, burnFactory: A, controllerFactory: A }),
    ).not.toThrow();
  });

  it('refuses a beneficiary derived against another factory', () => {
    expect(() =>
      assertPublishedFactoryBound({ version: 'v2', published: B, burnFactory: A, controllerFactory: B }),
    ).toThrow(/derived against accountFactory 0x00000000000000000000000000000000000000aa/);
  });

  it('refuses a recorded factory the blessed controller does not bind', () => {
    expect(() =>
      assertPublishedFactoryBound({ version: 'v2', published: B, burnFactory: B, controllerFactory: A }),
    ).toThrow(/binds accountFactory 0x00000000000000000000000000000000000000aa/);
  });
});
