import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalAbi, OxidePortalBytecode } from '../abis/OxidePortal.js';
import { OxidePortalContract } from '../oxide_portal.js';

/** Mirrors `OxidePortal.RefundVerifiers`. */
export interface PortalRefundVerifiers {
  frozenNotes: EthAddress;
  frozenDeposit: EthAddress;
  unprocessedDeposit: EthAddress;
}

export interface DeployOxidePortalArgs {
  owner: EthAddress;
  pool: EthAddress;
  certManager: EthAddress;
  nitroValidator: EthAddress;
  /** ERC20 the portal escrows. Fee-on-transfer / rebasing tokens are unsupported. */
  underlying: EthAddress;
  /** Aztec registry the portal resolves the rollup from, by `rollupVersion`. */
  registry: EthAddress;
  rollupVersion: bigint;
  verifiers: PortalRefundVerifiers;
  rate: bigint;
  globalLimit: bigint;
}

/// Does not call `initialize` (the caller does that once the L2 portal address is known) and does not register a TEE.
export async function deployOxidePortal(
  client: ExtendedViemWalletClient,
  args: DeployOxidePortalArgs,
): Promise<OxidePortalContract> {
  const { address } = await deployL1Contract(client, OxidePortalAbi, OxidePortalBytecode, [
    args.owner.toString(),
    args.pool.toString(),
    args.certManager.toString(),
    args.nitroValidator.toString(),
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
