import type { ContractDeployment } from './types.js';

export interface ForgeVerifyOptions {
  /** Foundry chain name/id, e.g. `sepolia`. */
  chain: string;
}

/**
 * Builds the argv for `forge verify-contract` (excluding the leading `forge`) for one deployment.
 *
 * The Etherscan API key is intentionally NOT placed on the command line — `forge` reads it from the
 * `ETHERSCAN_API_KEY` environment variable, which keeps the secret out of process listings and CI
 * logs. `--watch` blocks until the explorer reports a terminal verification status. Constructor args
 * are passed only when the constructor takes arguments.
 */
export function buildVerifyArgs(deployment: ContractDeployment, opts: ForgeVerifyOptions): string[] {
  const args = ['verify-contract', deployment.address, deployment.fqn, '--chain', opts.chain, '--watch'];
  if (deployment.constructorArgs && deployment.constructorArgs !== '0x') {
    args.push('--constructor-args', deployment.constructorArgs);
  }
  return args;
}

/**
 * True when explorer/forge output indicates the source was already verified. Re-running a deploy's
 * verification (e.g. a redeploy to the same address, or a retried CI step) should be idempotent, so
 * an already-verified contract counts as success, not failure.
 */
export function isAlreadyVerified(output: string): boolean {
  const s = output.toLowerCase();
  return (
    s.includes('already verified') ||
    s.includes('already been verified') ||
    s.includes('smart-contract already verified')
  );
}

const EXPLORER_BASE: Readonly<Record<string, string>> = {
  sepolia: 'https://sepolia.etherscan.io',
  mainnet: 'https://etherscan.io',
  'ethereum-mainnet': 'https://etherscan.io',
};

/** Block-explorer source URL for a verified address, or null for an unmapped chain. */
export function explorerAddressUrl(chain: string, address: string): string | null {
  const base = EXPLORER_BASE[chain.toLowerCase()];
  return base ? `${base}/address/${address}#code` : null;
}
