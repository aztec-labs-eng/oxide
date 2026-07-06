import { RollupContract } from '@aztec/ethereum/contracts';
import { AztecNode } from '@aztec/stdlib/interfaces/client';

import { OxidePortalAbi } from '@oxide/l1-contracts';
import { OxidePortalContract } from '@oxide/l1-contracts/oxide_portal.js';
import { ProverClaim } from '@oxide/l1-contracts/pool.js';
import { buildProverClaim } from '@oxide/oxide-client/atlatl/prover_claim.js';
import { extractWithdrawalMessages } from '@oxide/oxide-client/published_withdrawal.js';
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
import { type Hex, getAbiItem, toFunctionSelector } from 'viem';

import { estimateProverClaimOperationGas } from './gas_model.js';

const WITHDRAW_OPERATION_SELECTOR: Hex = toFunctionSelector(getAbiItem({ abi: OxidePortalAbi, name: 'withdraw' }));

/** Dependencies needed to assemble submittable claims (the claim-collector path). */
export interface ProverClaimAdaptorDeps {
  node: AztecNode;
  portal: OxidePortalContract;
  rollup: RollupContract;
  signer: TeeSigner;
}

/** Discovery-only adaptor for the early-submit policy: finds prover-claimable messages; no signer needed. */
export class ProverClaimDiscoveryAdaptor implements ProverClaimDiscoveryPortalAdaptor {
  buildProverClaims(tx: ObservedTx): ProverClaimResult[] {
    return extractWithdrawalMessages(tx.txEffect).map((withdrawal, withdrawalIndex) => ({
      content: getWithdrawContentHash(
        withdrawal.l1Recipient,
        withdrawal.amount,
        withdrawal.processorTip,
        withdrawal.proverTip,
        withdrawal.randomness,
      ),
      operationSelector: WITHDRAW_OPERATION_SELECTOR,
      operationGas: estimateProverClaimOperationGas(),
      proverTip: withdrawal.proverTip,
      withdrawalIndex,
    }));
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
