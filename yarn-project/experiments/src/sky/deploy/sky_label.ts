// The label fragment a Sky release hands the operator.
//
// A Sky deployment is an ordinary managed label. The four contracts below are bound into it as `existing` entries,
// each with the runtime code hash the chain will report and the `checks` that the pipeline merges over its own
// expected immutables for that node. Everything else of the label is what the pipeline always builds.
//
// Two facts of the pipeline shape the fragment:
//
//   * a `portal` bound as `existing` gives the label its token, read from the portal's `UNDERLYING`. For this label
//     that token is sUSDS, so the pipeline expects sUSDS wherever `tupleImmutables` names the label's token; and
//   * an `existing` entry's `checks` replace the expected immutable of each getter they name, and a getter the
//     checks leave out keeps the pipeline's expectation.
//
// So an entry names only the getters whose real value is not what the pipeline expects for an sUSDS label: the Sky
// executor's `ASSET` and the withdrawal subsidy's `TOKEN` are DAI, and off mainnet the FPC funder's
// `TESTNET_TOKEN` is DAI. Every other getter keeps the pipeline's expectation, so the pipeline checks the bound
// contracts against the label itself: its rollup, its caps, its cut and its `claimFpc` must agree with the layer.
//
// Every address is lowercase, because the desired-environment schema lowercases an address before it compares one,
// and every check uses the immutable name and value format `tupleImmutables` uses.
import type { Address } from 'viem';

import { MAINNET_CHAIN_ID, SUSDS_PORTAL_FPC_FUNDING_CUT } from './sky_layer.js';
import type { SkyLayerSnapshot } from './sky_layer.js';

/**
 * The tuple nodes a Sky label binds instead of building. `fpcFunder` is the DAI deployment's, so the two labels
 * fund one fee-payment contract; the other three are this layer's.
 */
export const SKY_LABEL_NODES = ['portal', 'plainWithdrawalExecutor', 'withdrawalSubsidy', 'fpcFunder'] as const;
export type SkyLabelNode = (typeof SKY_LABEL_NODES)[number];

/**
 * The flows of `withdrawalSubsidy.setFlowPricing`, in the names the pipeline gives its bindings. They must agree
 * with `EXECUTOR_FLOW` in `scripts/src/deploy/desired/l1_tuple.ts`.
 */
export const WITHDRAWAL_SUBSIDY_FLOWS = [
  'Withdrawal',
  'FrozenNotesRefund',
  'FrozenDepositRefund',
  'UnprocessedDepositRefund',
] as const;

/** One bound contract: `ExistingTupleContractSchema`, with the immutables that override the pipeline's expected ones. */
export interface SkyExistingContract {
  address: string;
  codeHash: string;
  checks?: Record<string, string>;
}

/** The fragment the operator pastes into a managed label. It carries nothing else the label needs. */
export interface SkyLabelFragment {
  existing: Record<SkyLabelNode, SkyExistingContract>;
}

const lower = (value: string): string => value.toLowerCase();

function contract(address: string, codeHash: string, checks: Record<string, string> = {}): SkyExistingContract {
  const entries = Object.entries(checks).map(([name, value]) => [name, lower(value)]);
  return {
    address: lower(address),
    codeHash: lower(codeHash),
    ...(entries.length > 0 ? { checks: Object.fromEntries(entries) } : {}),
  };
}

/**
 * The `existing` block of a Sky label. Every value comes from the layer's own inputs or from the environment it
 * was read against, so a check can only disagree with the chain if the layer does.
 */
export function skyLabelFragment(layer: SkyLayerSnapshot): SkyLabelFragment {
  const i = layer.prediction.inputs;
  const a = layer.prediction.addresses;
  const r = layer.prediction.route;
  const e = layer.environment;
  const h = layer.codeHashes;
  return {
    existing: {
      // The sUSDS portal. The pipeline expects every one of its immutables from the label, so it needs no check.
      portal: contract(a.sUsdsPortal, h.sUsdsPortal),
      // The Sky executor is the plain executor of the sUSDS portal. Its `ASSET` is DAI, which is the payout token
      // the relayer reads.
      plainWithdrawalExecutor: contract(a.skyWithdrawalExecutor, h.skyWithdrawalExecutor, { ASSET: r.dai }),
      // The withdrawal subsidy is built with the DAI portal, so it pays DAI.
      withdrawalSubsidy: contract(a.withdrawalSubsidy, h.withdrawalSubsidy, { TOKEN: r.dai }),
      // The DAI deployment's funder. Off mainnet it is a testnet funder that mints DAI, the environment token.
      fpcFunder: contract(
        i.fpcFunder,
        e.fpcFunder.codeHash,
        i.chainId === MAINNET_CHAIN_ID ? {} : { TESTNET_TOKEN: r.dai },
      ),
    },
  };
}

/** The `bindingWrites` names of the Sky withdrawal subsidy, as `tupleBindingCalls` names them. */
export function skyLabelBindingWrites(postDeployOwner?: Address): string[] {
  return [
    ...WITHDRAWAL_SUBSIDY_FLOWS.map(flow => `withdrawalSubsidy.setFlowPricing(${flow})`),
    ...(postDeployOwner ? [`withdrawalSubsidy.owner = ${postDeployOwner}`] : []),
  ];
}

/** What the operator must set on the label by hand, because no fragment can say it. */
export function skyLabelNotes(layer: SkyLayerSnapshot): string[] {
  const i = layer.prediction.inputs;
  const writes = skyLabelBindingWrites()
    .map(name => `\`${name}\``)
    .join(', ');
  return [
    "Copy the DAI label's `claimFpc` block into this label, so the manifest names the same fee-payment contract " +
      'that the shared FPC funder pays.',
    `Set \`fpcFundingCut\` to ${SUSDS_PORTAL_FPC_FUNDING_CUT} on this label. The bound sUSDS portal takes no cut.`,
    `Set \`caps\` to \`{ "rate": "${i.rate}", "globalLimit": "${i.globalLimit}" }\` and \`rollupVersion\` to ` +
      `"${i.rollupVersion}" on this label, the values the sUSDS portal was built with. The pipeline checks the ` +
      'portal against the label, so a different value blocks the plan.',
    `List the Sky withdrawal subsidy bindings in \`bindingWrites\`: ${writes}, and ` +
      '`withdrawalSubsidy.owner = <postDeployOwner>` when `postDeployOwner` is set. The pipeline treats a binding ' +
      'on a bound contract as read-only unless the label names it, and this subsidy is new and unconfigured.',
  ];
}
