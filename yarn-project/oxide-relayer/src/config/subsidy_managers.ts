import type { EthAddress } from '@aztec/foundation/eth-address';

/**
 * Resolve one subsidy-manager address, the operator's CLI/env value winning over the registry's published default.
 * The registry publishes the zero address for a manager it hasn't provisioned yet, which is an error here.
 */
export function resolveSubsidyManager(opts: {
  cliValue: EthAddress | undefined;
  registryValue: EthAddress;
  flag: string;
  envVar: string;
}): EthAddress {
  if (opts.cliValue) {
    return opts.cliValue;
  }
  if (!opts.registryValue.isZero()) {
    return opts.registryValue;
  }
  throw new Error(`${opts.flag} is required: pass it, its ${opts.envVar} env var, or publish it in the env registry.`);
}
