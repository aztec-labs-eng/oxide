import type { Fr } from '@aztec-labs/aztec.js/fields';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';
import type { TxReceipt } from '@aztec-labs/stdlib/tx';

import type { ProverClaim } from '@oxide/l1-contracts/oxide_portal.js';
import { buildProverClaim } from '@oxide/oxide-client/atlatl/index.js';

import type { RollupSetup } from '../rollup/rollup_setup.js';
import type { Portal } from './portal.js';

/**
 * Builds the prover claim for the first withdrawal of `receipt`'s burn tx. The claim goes to the prover that proved
 * the burn's epoch, and the TEE signs its finalization against `archiveRoot`.
 */
export async function buildProverClaimFor(
  rollupSetup: RollupSetup,
  portal: Portal,
  receipt: TxReceipt,
  archiveRoot: Fr,
): Promise<{ prover: EthAddress; claim: ProverClaim }> {
  const { prover, proofLength } = await rollupSetup.findProverSubmissionForReceipt(receipt);
  const claim = await buildProverClaim(portal.l1Context(), {
    txHash: receipt.txHash,
    archiveRoot,
    withdrawalIndex: 0,
    proofLength,
  });
  return { prover, claim };
}

/** Sends `claims` to the portal from the L1 account of `prover`. */
export async function claimProverTips(
  rollupSetup: RollupSetup,
  portal: Portal,
  prover: EthAddress,
  claims: ProverClaim[],
): Promise<void> {
  const proverPortal = await rollupSetup.portalAsProver(portal.portal, prover);
  await proverPortal.claimProverTips(portal.proverSubsidyAddress, claims, { waitForReceipt: true });
}
