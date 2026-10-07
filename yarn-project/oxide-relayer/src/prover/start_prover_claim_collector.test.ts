import { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { RegisteredTeeSigner } from '@oxide/oxide-client/types.js';

import { beforeEach, describe, expect, it, jest } from '@jest/globals';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import type { L1SubmissionBatcher } from '../l1_submission_batcher.js';
import type { ChainlinkPriceOracle } from '../price_oracle/chainlink_price_oracle.js';
import type { RelayerL1TxUtils } from '../relayer_l1_tx_utils.js';

const connect = jest.fn(() => Promise.resolve({} as RegisteredTeeSigner));
jest.unstable_mockModule('@oxide/oxide-client/fleet_signer.js', () => ({ FleetSigner: { connect } }));
const create = jest.fn((_args: { signer: RegisteredTeeSigner }) => Promise.resolve({ start: () => Promise.resolve() }));
jest.unstable_mockModule('./prover_claim/oxide_prover_claim_reward_collector.js', () => ({
  OxideProverClaimRewardCollector: { create },
}));
const { startProverClaimCollector } = await import('./start_prover_claim_collector.js');

const config = { aztecNodeUrl: 'http://node.example' } as unknown as RunConfig;
const l1TxUtils = { getSenderAddress: () => EthAddress.random(), client: {} } as unknown as RelayerL1TxUtils;
const batcher = {} as L1SubmissionBatcher;
const priceOracle = {} as ChainlinkPriceOracle;

function publicConfig(enclaveUrl: string): DeploymentEnvManifestPublicConfig {
  return {
    portal: EthAddress.random(),
    proverSubsidy: EthAddress.random(),
    enclaveUrl,
  } as unknown as DeploymentEnvManifestPublicConfig;
}

describe('startProverClaimCollector', () => {
  beforeEach(() => {
    connect.mockClear();
    create.mockClear();
  });

  it('finalizes claims with an injected signer and needs no enclave', async () => {
    const signer = {} as RegisteredTeeSigner;

    await startProverClaimCollector(config, publicConfig(''), l1TxUtils, batcher, priceOracle, signer);

    expect(connect).not.toHaveBeenCalled();
    expect(create.mock.calls[0]![0].signer).toBe(signer);
  });

  it('connects to the published enclave fleet when no signer is injected', async () => {
    await startProverClaimCollector(config, publicConfig('https://enclave.example'), l1TxUtils, batcher, priceOracle);

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('refuses to start with neither an injected signer nor a published enclave', async () => {
    await expect(startProverClaimCollector(config, publicConfig(''), l1TxUtils, batcher, priceOracle)).rejects.toThrow(
      /requires enclaveUrl/,
    );
    expect(create).not.toHaveBeenCalled();
  });
});
