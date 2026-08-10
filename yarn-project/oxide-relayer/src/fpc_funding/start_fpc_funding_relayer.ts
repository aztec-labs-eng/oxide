import type { ViemPublicClient } from '@aztec/ethereum/types';
import { EthAddress } from '@aztec/foundation/eth-address';

import type { QueuedL1TxUtils } from '@atlatl/atlatl-js';

import type { RunConfig } from '../cli/config.js';
import type { DeploymentEnvManifestPublicConfig } from '../config/deployment_env_manifest.js';
import { resolveSubsidyManager } from '../config/subsidy_managers.js';
import { FPCFundingRelayer } from './fpc_funding_relayer.js';
import type { IntermediateHop } from './submitter.js';

/** Start the FPC funding bounty racer for the configured funder. Requires the quoter and ETH/USD feed when
 *  submission is enabled: profit-gated submission with no feed configured refuses to start (fail closed). */
export function startFpcFundingRelayer(
  config: RunConfig,
  publicConfig: DeploymentEnvManifestPublicConfig,
  publicClient: ViemPublicClient,
  l1TxUtils: QueuedL1TxUtils | undefined,
): FPCFundingRelayer {
  const fpcFunder = resolveSubsidyManager({
    cliValue: config.fpcFunder,
    manifestValue: publicConfig.fpcFunder,
    flag: '--fpc-funder',
    envVar: 'OXIDE_RELAYER_FPC_FUNDER',
  });

  if (l1TxUtils && (!config.fpcFundingQuoter || !config.fpcFundingEthUsdFeed)) {
    throw new Error(
      'fpc-funding submission needs --fpc-funding-quoter and --fpc-funding-eth-usd-feed (or their env vars); ' +
        'set DISABLE_SUBMISSION=true to run read-only.',
    );
  }

  const relayer = FPCFundingRelayer.create({
    publicClient,
    l1TxUtils,
    fpcFunder,
    quoter: config.fpcFundingQuoter ?? EthAddress.ZERO,
    intermediates: parseIntermediates(config.fpcFundingIntermediatesJson),
    ethUsdFeed: config.fpcFundingEthUsdFeed ?? EthAddress.ZERO,
    boldUsdFeed: config.fpcFundingBoldUsdFeed,
    minProfitUsd: config.fpcFundingMinProfitUsd ?? 0n,
    slippageBps: config.fpcFundingSlippageBps ?? 100,
    pollIntervalMs: config.fpcFundingPollIntervalMs,
  });
  relayer.start();
  return relayer;
}

/** Parse the JSON intermediates option; an absent option means no candidate routes and every tick no-ops. */
function parseIntermediates(json: string | undefined): IntermediateHop[] {
  if (!json) {
    return [];
  }
  const raw = JSON.parse(json) as {
    currency: string;
    boldLegFee: number;
    boldLegTickSpacing: number;
    aztecLegFee: number;
    aztecLegTickSpacing: number;
  }[];
  return raw.map(hop => ({
    currency: EthAddress.fromString(hop.currency),
    boldLegFee: hop.boldLegFee,
    boldLegTickSpacing: hop.boldLegTickSpacing,
    aztecLegFee: hop.aztecLegFee,
    aztecLegTickSpacing: hop.aztecLegTickSpacing,
  }));
}
