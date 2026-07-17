import type { EthAddress } from '@aztec/foundation/eth-address';

/**
 * Resolve one subsidy-manager address: an explicit CLI flag or `OXIDE_RELAYER_*` env var (already merged into
 * `cliValue` by Commander) wins over the env registry's published default; neither present is a pointed error.
 */
export function resolveSubsidyManager(opts: {
  cliValue: EthAddress | undefined;
  registryValue: EthAddress | undefined;
  flag: string;
  envVar: string;
}): EthAddress {
  const value = opts.cliValue ?? opts.registryValue;
  if (!value) {
    throw new Error(
      `${opts.flag} is required: pass it, its ${opts.envVar} env var, or publish it in the env registry.`,
    );
  }
  return value;
}
