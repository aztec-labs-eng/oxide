import type { EthAddress } from '@aztec/foundation/eth-address';

/**
 * Resolve one subsidy-manager address: an explicit CLI flag or `OXIDE_RELAYER_*` env var (already merged into
 * `cliValue` by Commander) wins over the deployment env manifest's published default. The manifest publishes the zero
 * address for a manager it hasn't provisioned yet, so a zero `manifestValue` without a `cliValue` is a pointed
 * error rather than a silently-accepted "manager".
 */
export function resolveSubsidyManager(opts: {
  cliValue: EthAddress | undefined;
  manifestValue: EthAddress;
  flag: string;
  envVar: string;
}): EthAddress {
  if (opts.cliValue) {
    return opts.cliValue;
  }
  if (!opts.manifestValue.isZero()) {
    return opts.manifestValue;
  }
  throw new Error(`${opts.flag} is required: pass it, its ${opts.envVar} env var, or publish it in the env manifest.`);
}
