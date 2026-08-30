import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import type { RunConfig } from './cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from './config/deployment_env_manifest.js';
import { withResolvedSubsidyManagers } from './main.js';

const config = (modes: RunConfig['modes']): RunConfig =>
  ({ modes, disableSubmission: false, withdrawalSubsidyManager: undefined }) as RunConfig;

const publicConfig = (withdrawalSubsidyManager: EthAddress): DeploymentEnvManifestPublicConfig =>
  ({ withdrawalSubsidyManager }) as DeploymentEnvManifestPublicConfig;

describe('withResolvedSubsidyManagers', () => {
  it('does not require a withdrawal subsidy manager for withdrawals-only operation', () => {
    expect(
      withResolvedSubsidyManagers(config(['withdrawals']), publicConfig(EthAddress.ZERO)).withdrawalSubsidyManager,
    ).toBeUndefined();
  });

  it('requires a withdrawal subsidy manager for epoch-proofs operation', () => {
    expect(() => withResolvedSubsidyManagers(config(['epoch-proofs']), publicConfig(EthAddress.ZERO))).toThrow(
      '--withdrawal-subsidy-manager is required',
    );
  });
});
