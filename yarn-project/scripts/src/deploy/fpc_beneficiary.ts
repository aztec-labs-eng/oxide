import type { FpcBeneficiaryBurn } from '@oxide/deploy-lib/state.js';

/** Refuse a beneficiary some earlier portal already baked in. `OxidePortal.FPC_FUNDER` and
 *  `FPCFunder.L2_BENEFICIARY` are both immutable, so a reused beneficiary can never be repointed. */
export function assertFpcBeneficiaryFresh(
  beneficiary: string,
  burns: readonly FpcBeneficiaryBurn[],
  ctx: { deploymentEnv: string; acknowledged: boolean },
): void {
  const burnt = burns.find(b => b.beneficiary?.toLowerCase() === beneficiary.toLowerCase());
  if (!burnt) {
    return;
  }
  if (ctx.acknowledged) {
    console.error(
      `WARNING: reusing FPC beneficiary ${beneficiary}, already baked into portal ${burnt.portal} ` +
        `(version ${burnt.version}) — --reuse-fpc-beneficiary given.`,
    );
    return;
  }
  throw new Error(
    `FPC beneficiary ${beneficiary} was already baked into portal ${burnt.portal} (version ${burnt.version}) ` +
      `on '${ctx.deploymentEnv}'. A fresh portal needs a fresh beneficiary: the ClaimFPC at that address is ` +
      `configured against the retired deployment's constants and its configure is one-shot, and both ` +
      `OxidePortal.FPC_FUNDER and FPCFunder.L2_BENEFICIARY are immutable, so this pairing cannot be fixed ` +
      `after the broadcast. Bump CLAIM_FPC_SALT on the zkmoney side, take the new counterfactual, and re-seed ` +
      `it (seed --fpc-beneficiary 0x… --force). Pass --reuse-fpc-beneficiary only if this redeploy moves ` +
      `nothing the ClaimFPC config binds.`,
  );
}
