import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import type { RunConfig } from './cli/config.js';
import type {
  DeploymentEnvManifestPublicConfig,
  ResolvedManifestDeployment,
} from './config/deployment_env_manifest.js';
import { assertSubsidyManagersPublished } from './main.js';

const config = (modes: RunConfig['modes'], disableSubmission = false): RunConfig =>
  ({ modes, disableSubmission }) as RunConfig;

const deployment = (withdrawalSubsidyManager: EthAddress): ResolvedManifestDeployment => ({
  label: 'v4',
  publicConfig: {
    portal: EthAddress.random(),
    depositSubsidyManager: EthAddress.random(),
    withdrawalSubsidyManager,
  } as DeploymentEnvManifestPublicConfig,
});

describe('assertSubsidyManagersPublished', () => {
  it('does not require a withdrawal subsidy manager for withdrawals-only operation', () => {
    expect(() => assertSubsidyManagersPublished(config(['withdrawals']), deployment(EthAddress.ZERO))).not.toThrow();
  });

  it('requires a withdrawal subsidy manager for epoch-proofs operation', () => {
    expect(() => assertSubsidyManagersPublished(config(['epoch-proofs']), deployment(EthAddress.ZERO))).toThrow(
      'publishes the zero address for withdrawalSubsidyManager',
    );
  });

  it('requires nothing when submission is disabled', () => {
    expect(() =>
      assertSubsidyManagersPublished(config(['epoch-proofs'], true), deployment(EthAddress.ZERO)),
    ).not.toThrow();
  });
});
