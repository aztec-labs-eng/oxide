import { environmentFor } from '@oxide/deploy-lib/environment_config.js';
import type { Env } from '@oxide/deploy-lib/state.js';

export type EthFundingRole =
  | 'protocol-deployer'
  | 'resolver-deployer'
  | 'tee-registrar'
  | 'resolver-record-owner'
  | 'relayer'
  | 'bundler';

export interface EthFundingPolicy {
  minimumEth: string;
  targetEth: string;
}

export interface EnvironmentFundingPolicy {
  automated: boolean;
  eth: Record<EthFundingRole, EthFundingPolicy>;
}

// The two deployers broadcast the heavy artifacts (each Honk verifier alone is ~4-5M gas), so they
// carry extra headroom against Sepolia gas spikes; the other roles send small, infrequent txs.
const TESTNET_ETH: Record<EthFundingRole, EthFundingPolicy> = {
  'protocol-deployer': { minimumEth: '0.2', targetEth: '0.25' },
  'resolver-deployer': { minimumEth: '0.2', targetEth: '0.25' },
  'tee-registrar': { minimumEth: '0.05', targetEth: '0.132' },
  'resolver-record-owner': { minimumEth: '0.05', targetEth: '0.1' },
  relayer: { minimumEth: '0.05', targetEth: '0.1' },
  bundler: { minimumEth: '0.02', targetEth: '0.09' },
};

export function fundingPolicyFor(env: Env): EnvironmentFundingPolicy {
  return {
    automated: environmentFor(env).tier !== 'production',
    eth: TESTNET_ETH,
  };
}
