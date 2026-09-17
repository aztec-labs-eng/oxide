import { EthAddress } from '@aztec/foundation/eth-address';

import { WithdrawalSubsidyManagerAbi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';

import { EarlySubmitPortalConfig } from '@atlatl/atlatl-js/profitable_partial_epoch_policy/index.js';
import { PortalContext, ProverClaimPortalConfig } from '@atlatl/atlatl-js/prover_claim_lib/index.js';

import { ProverClaimAdaptor, ProverClaimAdaptorDeps, ProverClaimDiscoveryAdaptor, WithdrawalsOf } from './adaptor.js';

export interface CreatePortalConfigOptions {
  portal: OxidePortalContract;
  subsidyManager: EthAddress;
  /** How the caller re-finds a burn tx's withdrawals; see {@link WithdrawalsOf}. */
  withdrawalsOf: WithdrawalsOf;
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
  const manager = { address: options.subsidyManager.toString(), abi: WithdrawalSubsidyManagerAbi } as const;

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
      client.readContract({ ...manager, functionName: 'batchProverSubsidy', args: [numClaims] }),
  };
}

/** Config for the claim collector: its adaptor can also assemble claims for submission. */
export async function createClaimPortalConfig(
  options: CreatePortalConfigOptions & { adaptorDeps: ProverClaimAdaptorDeps },
): Promise<ProverClaimPortalConfig & { adaptor: ProverClaimAdaptor }> {
  return {
    context: await buildContext(options),
    adaptor: await ProverClaimAdaptor.create(options.adaptorDeps),
  };
}
