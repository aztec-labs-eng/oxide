import { deployL1Contract } from '@aztec/ethereum/deploy-l1-contract';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import type { EthAddress } from '@aztec/foundation/eth-address';

import { TEEPortalAbi, TEEPortalBytecode } from '../abis/TEEPortal.js';
import { TEEPortalContract } from '../tee_portal.js';

/**
 * Aztec rollup wiring forwarded into the TEEPortal constructor as the `_aztec` tuple.
 * Mirrors `TEEPortal.AztecWiring` field-for-field.
 */
export interface AztecWiring {
  inbox: EthAddress;
  outbox: EthAddress;
  rollup: EthAddress;
  registry: EthAddress;
  /** Honk verifier called from `withdrawFrozenNotes` — the `FrozenNotesEscapeDoorVerifier`. */
  frozenNotesEscapeDoorVerifier: EthAddress;
  /** Honk verifier called from `withdrawFrozenMessage` — the `FrozenMessageEscapeDoorVerifier`. */
  frozenMessageEscapeDoorVerifier: EthAddress;
  /** Honk verifier called from `withdrawUnprocessedMessage` — the `UnprocessedMessageEscapeDoorVerifier`. */
  unprocessedMessageEscapeDoorVerifier: EthAddress;
  /** Aztec rollup version this portal will be paired with. */
  rollupVersion: bigint | number;
}

export interface DeployTEEPortalArgs {
  /** L1 owner — only address allowed to call `initialize`, `setApprovedTeePcr0`, `freeze`. */
  owner: EthAddress;
  certManager: EthAddress;
  nitroValidator: EthAddress;
  predicate: EthAddress;
  /** ERC20 the portal escrows. Fee-on-transfer / rebasing tokens are unsupported. */
  underlying: EthAddress;
  aztec: AztecWiring;
  /** Caps configuration. Tests typically disable caps with `rate: 0n` and large limits. */
  rate: bigint;
  globalLimit: bigint;
  txLimit: bigint;
}

/**
 * Deploys the `TEEPortal` and returns a ready-to-use `TEEPortalContract` wrapper bound to the
 * deployed address. Does **not** call `initialize` — callers do that once the L2 bridge address
 * is known. Does **not** register a TEE.
 */
export async function deployTeePortal(
  client: ExtendedViemWalletClient,
  args: DeployTEEPortalArgs,
): Promise<TEEPortalContract> {
  const { address } = await deployL1Contract(client, TEEPortalAbi, TEEPortalBytecode, [
    args.owner.toString(),
    args.certManager.toString(),
    args.nitroValidator.toString(),
    args.predicate.toString(),
    args.underlying.toString(),
    {
      inbox: args.aztec.inbox.toString(),
      outbox: args.aztec.outbox.toString(),
      rollup: args.aztec.rollup.toString(),
      registry: args.aztec.registry.toString(),
      frozenNotesEscapeDoorVerifier: args.aztec.frozenNotesEscapeDoorVerifier.toString(),
      frozenMessageEscapeDoorVerifier: args.aztec.frozenMessageEscapeDoorVerifier.toString(),
      unprocessedMessageEscapeDoorVerifier: args.aztec.unprocessedMessageEscapeDoorVerifier.toString(),
      rollupVersion: BigInt(args.aztec.rollupVersion),
    },
    args.rate,
    args.globalLimit,
    args.txLimit,
  ]);
  return new TEEPortalContract(client, address);
}
