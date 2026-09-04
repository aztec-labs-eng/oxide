import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { Fr } from '@aztec/foundation/curves/bn254';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalAbi, OxidePortalBytecode } from '../abis/OxidePortal.js';
import { OxidePortalContract } from '../oxide_portal.js';

/**
 * The oxide refund proof verifiers forwarded into the OxidePortal constructor as the `_verifiers`
 * tuple. Mirrors `OxidePortal.RefundVerifiers` field-for-field; each is a generated Honk verifier.
 */
export interface PortalRefundVerifiers {
  frozenNotes: EthAddress;
  frozenDeposit: EthAddress;
  unprocessedDeposit: EthAddress;
}

export interface DeployOxidePortalArgs {
  fpcFunder: EthAddress;
  fpcFundingCut: bigint;
  /** The `TeeRegistry` the portal asks whether a withdrawal signer is a registered TEE. Its `ROLLUP_VERSION` must match `rollupVersion`. */
  teeRegistry: EthAddress;
  /** The L2 token this portal is bound to, fixed at construction. */
  l2Token: Fr;
  /** ERC20 the portal escrows. Fee-on-transfer / rebasing tokens are unsupported. */
  underlying: EthAddress;
  /** Aztec registry; the portal resolves the rollup (and its inbox/outbox) from it by version. */
  registry: EthAddress;
  rollupVersion: bigint;
  verifiers: PortalRefundVerifiers;
  rate: bigint;
  globalLimit: bigint;
}

/**
 * Deploys the `OxidePortal` and returns a ready-to-use `OxidePortalContract` wrapper bound to the
 * deployed address. The portal is immutable from birth — the L2 token and the `TeeRegistry` are
 * constructor arguments, so there is no `initialize` step and no TEE registration here.
 */
export async function deployOxidePortal(
  client: ExtendedViemWalletClient,
  args: DeployOxidePortalArgs,
): Promise<OxidePortalContract> {
  const { address } = await deployL1Contract(client, OxidePortalAbi, OxidePortalBytecode, [
    { funder: args.fpcFunder.toString(), cut: args.fpcFundingCut },
    args.teeRegistry.toString(),
    args.l2Token.toString(),
    args.underlying.toString(),
    args.registry.toString(),
    args.rollupVersion,
    {
      frozenNotes: args.verifiers.frozenNotes.toString(),
      frozenDeposit: args.verifiers.frozenDeposit.toString(),
      unprocessedDeposit: args.verifiers.unprocessedDeposit.toString(),
    },
    args.rate,
    args.globalLimit,
  ]);
  return new OxidePortalContract(client, address);
}
