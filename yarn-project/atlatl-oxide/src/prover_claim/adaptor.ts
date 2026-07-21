import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import { RollupContract } from '@aztec/ethereum/contracts';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { ProverClaim } from '@oxide/l1-contracts/pool.js';
import { encodeProverClaimPolicyData } from '@oxide/oxide-client/atlatl/policy_data.js';
import { buildProverClaim } from '@oxide/oxide-client/atlatl/prover_claim.js';
import { computeSiloedWithdrawalTag, extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  ObservedTx,
  PortalContext,
  ProverClaimDiscoveryPortalAdaptor,
  ProverClaimPortalAdaptor,
  ProverClaimResult,
  TxRef,
} from '@atlatl/atlatl-js/prover_claim_lib/index.js';

/** Dependencies needed to assemble submittable claims (the claim-collector path). */
export interface ProverClaimAdaptorDeps {
  node: AztecNode;
  portal: OxidePortalContract;
  rollup: RollupContract;
  signer: TeeSigner;
}

/** Discovery-only adaptor for the early-submit policy: finds prover-claimable messages; no signer needed. */
export class ProverClaimDiscoveryAdaptor implements ProverClaimDiscoveryPortalAdaptor {
  /** Siloed withdrawal tag per portal; depends only on the L2 portal address, so computed once and reused. */
  private readonly siloedTags = new Map<string, Promise<Fr>>();

  async buildProverClaims(tx: ObservedTx, portal: PortalContext): Promise<ProverClaimResult[]> {
    const siloedTag = await this.siloedWithdrawalTag(portal.l2Portal);
    return extractWithdrawalMessages(tx.txEffect, siloedTag).map((withdrawal, withdrawalIndex) => ({
      content: getWithdrawContentHash(
        withdrawal.l1Recipient,
        withdrawal.amount,
        withdrawal.processorTip,
        withdrawal.proverTip,
        withdrawal.randomness,
      ),
      operationSelector: WITHDRAW_SELECTOR,
      proverTip: withdrawal.proverTip,
      policyData: encodeProverClaimPolicyData(
        withdrawal.l1Recipient,
        withdrawal.amount - withdrawal.processorTip - withdrawal.proverTip,
      ),
      withdrawalIndex,
    }));
  }

  private siloedWithdrawalTag(l2Portal: AztecAddress): Promise<Fr> {
    const key = l2Portal.toString();
    const existing = this.siloedTags.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const tag = computeSiloedWithdrawalTag(l2Portal);
    this.siloedTags.set(key, tag);
    return tag;
  }
}

/** Discovery + claim assembly for the claim collector. Requires the TEE signer and chain handles. */
export class ProverClaimAdaptor extends ProverClaimDiscoveryAdaptor implements ProverClaimPortalAdaptor {
  constructor(private readonly deps: ProverClaimAdaptorDeps) {
    super();
  }

  async buildProverClaimData(
    tx: TxRef,
    withdrawalIndex: number,
    proofLength: bigint,
    portal: PortalContext,
  ): Promise<ProverClaim> {
    const archiveRoot = await this.deps.rollup.archiveAt(tx.checkpointNumber);
    return buildProverClaim(
      { ...this.deps, l2Token: portal.l2Portal },
      { txHash: tx.txHash, archiveRoot, withdrawalIndex, proofLength },
    );
  }
}
