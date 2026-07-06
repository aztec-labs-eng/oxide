import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { OxidePortalAbi, OxidePortalBytecode } from '../abis/OxidePortal.js';
import { OxidePortalContract } from '../oxide_portal.js';

/**
 * Aztec rollup wiring forwarded into the OxidePortal constructor as the `_aztec` tuple.
 * Mirrors `OxidePortal.AztecWiring` field-for-field.
 */
export interface AztecWiring {
  inbox: EthAddress;
  outbox: EthAddress;
  rollup: EthAddress;
  registry: EthAddress;
  /** Honk verifier called from `refundFrozenNotes` — the `FrozenNotesRefundVerifier`. */
  frozenNotesRefundVerifier: EthAddress;
  /** Honk verifier called from `refundFrozenDeposit` — the `FrozenDepositRefundVerifier`. */
  frozenDepositRefundVerifier: EthAddress;
  /** Honk verifier called from `refundUnprocessedDeposit` — the `UnprocessedDepositRefundVerifier`. */
  unprocessedDepositRefundVerifier: EthAddress;
  /** Aztec rollup version this portal will be paired with. */
  rollupVersion: bigint | number;
}

export interface DeployOxidePortalArgs {
  /** L1 owner — only address allowed to call `initialize`, `approveTeePcr0`, `freeze`. */
  owner: EthAddress;
  pool: EthAddress;
  certManager: EthAddress;
  nitroValidator: EthAddress;
  /** ERC20 the portal escrows. Fee-on-transfer / rebasing tokens are unsupported. */
  underlying: EthAddress;
  aztec: AztecWiring;
  rate: bigint;
  globalLimit: bigint;
}

/**
 * Deploys the `OxidePortal` and returns a ready-to-use `OxidePortalContract` wrapper bound to the
 * deployed address. Does **not** call `initialize` — callers do that once the L2 portal address
 * is known. Does **not** register a TEE.
 */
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
    {
      inbox: args.aztec.inbox.toString(),
      outbox: args.aztec.outbox.toString(),
      rollup: args.aztec.rollup.toString(),
      registry: args.aztec.registry.toString(),
      frozenNotesRefundVerifier: args.aztec.frozenNotesRefundVerifier.toString(),
      frozenDepositRefundVerifier: args.aztec.frozenDepositRefundVerifier.toString(),
      unprocessedDepositRefundVerifier: args.aztec.unprocessedDepositRefundVerifier.toString(),
      rollupVersion: BigInt(args.aztec.rollupVersion),
    },
    args.rate,
    args.globalLimit,
  ]);
  return new OxidePortalContract(client, address);
}
