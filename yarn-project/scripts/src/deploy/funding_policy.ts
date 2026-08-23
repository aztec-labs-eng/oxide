import type { Env } from '@oxide/deploy-lib/state.js';

export type EthFundingRole =
  | 'protocol-deployer'
  | 'resolver-deployer'
  | 'tee-registrar'
  | 'resolver-record-owner'
  | 'relayer'
  | 'bundler';

export interface EthFundingPolicy {
  /** Refill trigger, in whole ETH as a decimal string. */
  minimumEth: string;
  /** Refill destination, in whole ETH as a decimal string. */
  targetEth: string;
}

export interface EnvironmentFundingPolicy {
  automated: boolean;
  eth: Record<EthFundingRole, EthFundingPolicy>;
}

/**
 * Operational runway rather than a mere non-zero check. `minimum` and `target` deliberately differ so one gas
 * payment does not immediately put a freshly-funded account back below its refill threshold.
 */
const TESTNET_ETH: Record<EthFundingRole, EthFundingPolicy> = {
  'protocol-deployer': { minimumEth: '0.25', targetEth: '1' },
  'resolver-deployer': { minimumEth: '0.25', targetEth: '1' },
  // Matches the existing registrar low-balance alarm; refill above it so the alarm clears with headroom.
  'tee-registrar': { minimumEth: '1', targetEth: '2' },
  'resolver-record-owner': { minimumEth: '0.05', targetEth: '0.2' },
  relayer: { minimumEth: '0.25', targetEth: '1' },
  bundler: { minimumEth: '0.05', targetEth: '0.25' },
};

export function fundingPolicyFor(env: Env): EnvironmentFundingPolicy {
  return {
    automated: env !== 'prod',
    eth: TESTNET_ETH,
  };
}
