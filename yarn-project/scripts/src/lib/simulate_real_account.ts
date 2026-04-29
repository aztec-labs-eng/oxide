import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { type OffchainMessage, extractOffchainOutput } from '@aztec/aztec.js/contracts';
import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import type { ExecutionPayload, TxExecutionRequest, TxSimulationResult } from '@aztec/stdlib/tx';
import type { OffchainEffect } from '@aztec/stdlib/tx';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

/**
 * Why this exists:
 *
 * `EmbeddedWallet.simulateViaEntrypoint` overrides the BaseWallet default to use a
 * **stub** schnorr account contract instead of the real one (see
 * aztec_packages/yarn-project/wallets/src/embedded/embedded_wallet.ts:233-287). The stub
 * skips signature verification and the replay-nullifier emit that the real entrypoint does,
 * so `context.side_effect_counter` at the start of an app call is *smaller* under the
 * stub-based simulate than under `wallet.sendTx` / `pxe.proveTx` (which use the real
 * account).
 *
 * For asserted_token_contract that is fatal: note `randomness` is computed as
 * `poseidon2(seed, side_effect_counter)`, so the value seen during our pre-`send` simulate
 * (used to pick a signature-capsule slot) does not match the value seen during the actual
 * proven send. The signature capsule we attach lands at the wrong slot, the real path
 * loads `Option::none()`, the contract embeds a zeroed signature into the AssertedNote,
 * and the on-chain note carries an invalid signature.
 *
 * Workaround: build the `TxExecutionRequest` exactly the way `wallet.sendTx` does (real
 * account entrypoint), then call `pxe.simulateTx` directly so we still skip proving but
 * exercise the same call chain. Same `side_effect_counter` at the app call → same
 * `randomness` → signature capsule slot lines up.
 *
 * The trade-off is the speed/expense the stub exists to avoid: this simulate runs the
 * full schnorr authwit dance kernelled, so it costs a few extra seconds. Worth it for
 * code paths where capsule slots depend on the simulator's notion of side-effect
 * positioning.
 */
export interface SimulateWithRealAccountResult {
  /** Filtered offchain effects (offchain messages stripped out, like ContractFunctionInteraction.simulate). */
  offchainEffects: OffchainEffect[];
  /** Decoded offchain messages, in case a caller cares. */
  offchainMessages: OffchainMessage[];
  /** The raw simulation result, for advanced use. */
  raw: TxSimulationResult;
}

export async function simulateWithRealAccount(
  wallet: EmbeddedWallet,
  payload: ExecutionPayload,
  opts: { from: AztecAddress; paymentMethod?: SponsoredFeePaymentMethod },
): Promise<SimulateWithRealAccountResult> {
  // EmbeddedWallet keeps the helpers we need behind `protected`. Reach in with a
  // narrow typed cast — same pattern we use for `pxe.getSyncedBlockHeader` etc.
  const internal = wallet as unknown as {
    pxe: {
      simulateTx: (req: TxExecutionRequest, opts: Record<string, unknown>) => Promise<TxSimulationResult>;
    };
    completeFeeOptions: (config: {
      from: AztecAddress;
      feePayer: AztecAddress | undefined;
      gasSettings: undefined;
      forEstimation: boolean;
    }) => Promise<unknown>;
    createTxExecutionRequestFromPayloadAndFee: (
      payload: ExecutionPayload,
      from: AztecAddress,
      feeOptions: unknown,
    ) => Promise<TxExecutionRequest>;
  };

  const feeOptions = await internal.completeFeeOptions({
    from: opts.from,
    feePayer: payload.feePayer,
    gasSettings: undefined,
    forEstimation: true,
  });
  const txRequest = await internal.createTxExecutionRequestFromPayloadAndFee(payload, opts.from, feeOptions);

  const raw = await internal.pxe.simulateTx(txRequest, {
    simulatePublic: true,
    skipFeeEnforcement: true,
    skipTxValidation: true,
    scopes: [opts.from],
    senderForTags: opts.from,
  });

  const anchorTimestamp = raw.publicInputs.constants.anchorBlockHeader.globalVariables.timestamp;
  const { offchainEffects, offchainMessages } = extractOffchainOutput(raw.offchainEffects, anchorTimestamp);
  return { offchainEffects, offchainMessages, raw };
}
