import type { EthAddress } from '@aztec/foundation/eth-address';

/** Resolve a configured subsidy manager, optionally accepting zero as disabled. */
export function resolveSubsidyManager(opts: {
  cliValue: EthAddress | undefined;
  manifestValue: EthAddress;
  flag: string;
  envVar: string;
  allowZero?: boolean;
}): EthAddress {
  if (opts.cliValue) {
    return opts.cliValue;
  }
  if (opts.allowZero || !opts.manifestValue.isZero()) {
    return opts.manifestValue;
  }
  throw new Error(`${opts.flag} is required: pass it, its ${opts.envVar} env var, or publish it in the env manifest.`);
}
