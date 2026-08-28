import { EthAddress } from '@aztec/foundation/eth-address';

import { ProverSubsidyManagerAbi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { EarlySubmitPortalConfig } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { PortalContext, ProverClaimPortalConfig } from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor } from './adaptor.js';

export interface CreatePortalConfigOptions {
  portal: OxidePortalContract;
  subsidyManager: EthAddress;
}

async function buildContext(options: CreatePortalConfigOptions): Promise<PortalContext> {
  const [l2Portal, token] = await Promise.all([options.portal.getL2Portal(), options.portal.getUnderlying()]);
  return { l1Portal: options.portal.address, l2Portal, token, subsidyManager: options.subsidyManager };
}

/** Discovery config for the early-submit policy, with the subsidy quoted by the deployed manager. */
export async function createPortalConfig(
  options: CreatePortalConfigOptions,
): Promise<EarlySubmitPortalConfig & { adaptor: ProverClaimDiscoveryAdaptor }> {
  const client = options.portal.client;
  if (options.subsidyManager.isZero()) {
    return {
      context: await buildContext(options),
      adaptor: await ProverClaimDiscoveryAdaptor.create(options),
      quoteProverSubsidy: () => Promise.resolve(0n),
    };
  }
  const manager = { address: options.subsidyManager.toString(), abi: ProverSubsidyManagerAbi } as const;

  const managerPortal = EthAddress.fromString(await client.readContract({ ...manager, functionName: 'PORTAL' }));
  if (!managerPortal.equals(options.portal.address)) {
    throw new Error(
      `Subsidy manager ${options.subsidyManager} is pinned to portal ${managerPortal}, not ${options.portal.address}`,
    );
  }
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimDiscoveryAdaptor.create(options),
    quoteProverSubsidy: numClaims =>
      client.readContract({ ...manager, functionName: 'proverSubsidy', args: [numClaims] }),
  };
}

/** Config for the claim collector: its adaptor can also assemble claims for submission. */
export async function createClaimPortalConfig(
  options: CreatePortalConfigOptions & { adaptorDeps: ProverClaimAdaptorDeps },
): Promise<ProverClaimPortalConfig & { adaptor: ProverClaimAdaptor }> {
  const quoteProverSubsidy = options.subsidyManager.isZero()
    ? () => Promise.resolve(0n)
    : (claimCount: bigint) =>
        options.portal.client.readContract({
          address: options.subsidyManager.toString(),
          abi: ProverSubsidyManagerAbi,
          functionName: 'proverSubsidy',
          args: [claimCount],
        });
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimAdaptor.create(options.adaptorDeps),
    quoteProverSubsidy,
  };
}
