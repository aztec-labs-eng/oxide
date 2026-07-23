import { RollupContract } from '@aztec/ethereum/contracts';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { FrozenEvent, OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { encodeProverClaimPolicyData } from '@oxide/oxide-client/atlatl/policy_data.js';
import { buildProverClaim } from '@oxide/oxide-client/atlatl/prover_claim.js';
import { computeSiloedWithdrawalTag, extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
import { WITHDRAW_SELECTOR } from '@oxide/oxide-client/selectors.js';
import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import { TeeSigner } from '@oxide/oxide-lib/types.js';

import {
  BuildProverClaimResult,
  ObservedTx,
  PortalContext,
  ProverClaimDiscoveryPortalAdaptor,
  ProverClaimPortalAdaptor,
  ProverClaimResult,
  TxRef,
} from '@atlatl/atlatl-js/prover_claim_lib/index.js';
import type { WatchContractEventReturnType } from 'viem';

type ProverClaimFreeze = Pick<FrozenEvent, 'checkpointNumber' | 'epochNumber' | 'freezeCheckpointCount'>;

/** Dependencies needed to assemble submittable claims (the claim-collector path). */
export interface ProverClaimAdaptorDeps {
  node: AztecNode;
  portal: OxidePortalContract;
  rollup: RollupContract;
  signer: TeeSigner;
}

/** Discovery-only adaptor for the early-submit policy: finds prover-claimable messages; no signer needed. */
export class ProverClaimDiscoveryAdaptor implements ProverClaimDiscoveryPortalAdaptor {
  async buildProverClaims(tx: ObservedTx, portal: PortalContext): Promise<ProverClaimResult[]> {
    const siloedTag = await computeSiloedWithdrawalTag(portal.l2Portal);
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
}

/** Discovery + claim assembly for the claim collector. Requires the TEE signer and chain handles. */
export class ProverClaimAdaptor extends ProverClaimDiscoveryAdaptor implements ProverClaimPortalAdaptor {
  private unwatch?: WatchContractEventReturnType;

  private constructor(
    private readonly deps: ProverClaimAdaptorDeps,
    /** Freeze boundary the adaptor gates against. Undefined until the portal freezes. */
    private freeze: ProverClaimFreeze | undefined,
  ) {
    super();
  }

  static async create(deps: ProverClaimAdaptorDeps): Promise<ProverClaimAdaptor> {
    const adaptor = new ProverClaimAdaptor(deps, undefined);
    // Subscribe before reading `isFrozen` so a freeze landing during startup is caught by one path or the other.
    adaptor.unwatch = deps.portal.listenToFrozen(event => {
      adaptor.freeze = event;
      adaptor.unwatch?.();
      adaptor.unwatch = undefined;
    });
    if (await deps.portal.isFrozen()) {
      const [checkpointNumber, epochNumber, freezeCheckpointCount] = await Promise.all([
        deps.portal.getFreezeCheckpointNumber(),
        deps.portal.getFreezeEpochNumber(),
        deps.portal.getFreezeCheckpointCount(),
      ]);
      adaptor.freeze = { checkpointNumber, epochNumber, freezeCheckpointCount };
      adaptor.unwatch?.();
      adaptor.unwatch = undefined;
    }
    return adaptor;
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
  }

  /** Drop claims whose burn lands past the freeze boundary at discovery, so they never enter a batch. */
  override buildProverClaims(tx: ObservedTx, portal: PortalContext): Promise<ProverClaimResult[]> {
    if (this.isCutOffByFreeze(tx)) {
      return Promise.resolve([]);
    }
    return super.buildProverClaims(tx, portal);
  }

  async buildProverClaimData(
    tx: TxRef,
    withdrawalIndex: number,
    proofLength: bigint,
    portal: PortalContext,
  ): Promise<BuildProverClaimResult> {
    // Re-check the freeze boundary against the current snapshot: a freeze can land between discovery and assembly.
    if (this.isCutOffByFreeze(tx)) {
      return { status: 'error', reason: `Burn in epoch ${tx.epochNumber} is cut off by the freeze` };
    }

    // A freeze-epoch claim must verify against the pre-freeze root, so cap its proof length at the freeze
    // checkpoint count; a captured range that ran deeper (post-freeze proving) would otherwise revert on-chain.
    const effectiveProofLength =
      this.freeze !== undefined &&
      tx.epochNumber === this.freeze.epochNumber &&
      proofLength > this.freeze.freezeCheckpointCount
        ? this.freeze.freezeCheckpointCount
        : proofLength;
    const archiveRoot = await this.deps.rollup.archiveAt(tx.checkpointNumber);
    const proverClaim = await buildProverClaim(
      { ...this.deps, l2Token: portal.l2Portal },
      { txHash: tx.txHash, archiveRoot, withdrawalIndex, proofLength: effectiveProofLength },
    );
    return { status: 'success', proverClaim };
  }

  private isCutOffByFreeze(tx: Pick<TxRef, 'epochNumber' | 'checkpointNumber'>): boolean {
    if (!this.freeze) {
      return false;
    }
    return (
      tx.epochNumber > this.freeze.epochNumber ||
      (tx.epochNumber === this.freeze.epochNumber && tx.checkpointNumber > this.freeze.checkpointNumber)
    );
  }
}
