import { type ContractDeployment, buildVerifyArgs, explorerAddressUrl, isAlreadyVerified } from '@oxide/l1-contracts';

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseStringFlag } from '../lib/aws_env.js';

/**
 * Post-deploy contract verification for cd-dev. Reads the verification manifest emitted by
 * `deploy_bridge` (one {@link ContractDeployment} per L1 contract deployed this run) and
 * source-verifies each on a block explorer via `forge verify-contract`, so a user can read the
 * deployed TEEPortal / escape-door verifiers / CertManager source on Etherscan and confirm it
 * matches the audited repo — rather than trusting opaque bytecode.
 *
 * The Etherscan API key is read from the `ETHERSCAN_API_KEY` environment variable and forwarded to
 * `forge` via the child env (never the command line). Verification runs from the `l1-contracts/`
 * foundry project so `forge` reproduces the bytecode with the project's exact compiler settings
 * (solc + optimizer + evm_version from `foundry.toml`).
 *
 * First iteration is non-fatal: a failed verification logs loudly but exits 0 so it can't break the
 * deploy. Pass `--strict` to exit nonzero on any failure once verification is proven reliable, so
 * the deploy can be gated on it.
 *
 * Invocation:
 *
 *   ETHERSCAN_API_KEY=… yarn workspace @oxide/scripts run … verify-contracts \
 *     --manifest /tmp/verification-manifest.json --chain sepolia [--foundry-root <path>] [--strict]
 */

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
// dest/post_deploy/verify_contracts.js → repo root is four levels up, then `l1-contracts/`.
const DEFAULT_FOUNDRY_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..', '..', 'l1-contracts');

interface VerifyResult {
  deployment: ContractDeployment;
  status: 'verified' | 'already-verified' | 'failed';
  detail?: string;
}

function parseManifest(raw: string): ContractDeployment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Manifest is not valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error('Manifest must be a JSON array of contract deployments.');
  }
  return parsed.map((entry, i) => {
    const e = entry as Partial<ContractDeployment>;
    if (!e || typeof e.name !== 'string' || typeof e.fqn !== 'string' || typeof e.address !== 'string') {
      throw new Error(`Manifest entry ${i} is missing required fields (name, fqn, address).`);
    }
    if (typeof e.constructorArgs !== 'string' || !e.constructorArgs.startsWith('0x')) {
      throw new Error(`Manifest entry ${i} (${e.name}) has malformed constructorArgs.`);
    }
    return e as ContractDeployment;
  });
}

function verifyOne(
  deployment: ContractDeployment,
  opts: { chain: string; foundryRoot: string; etherscanApiKey: string },
): VerifyResult {
  const args = buildVerifyArgs(deployment, { chain: opts.chain });
  const proc = spawnSync('forge', args, {
    cwd: opts.foundryRoot,
    encoding: 'utf8',
    env: { ...process.env, ETHERSCAN_API_KEY: opts.etherscanApiKey },
  });
  const output = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`.trim();
  if (proc.error) {
    return { deployment, status: 'failed', detail: `failed to spawn forge: ${proc.error.message}` };
  }
  if (isAlreadyVerified(output)) {
    return { deployment, status: 'already-verified' };
  }
  if (proc.status === 0) {
    return { deployment, status: 'verified' };
  }
  return { deployment, status: 'failed', detail: output || `forge exited ${proc.status}` };
}

function main(): void {
  const argv = process.argv;
  const manifestPath = parseStringFlag(argv, 'manifest');
  if (!manifestPath) {
    throw new Error('--manifest <path> is required (the JSON array emitted by deploy_bridge).');
  }
  const chain = parseStringFlag(argv, 'chain') ?? 'sepolia';
  const foundryRoot = parseStringFlag(argv, 'foundry-root') ?? DEFAULT_FOUNDRY_ROOT;
  const strict = argv.includes('--strict');

  const etherscanApiKey = process.env.ETHERSCAN_API_KEY;
  if (!etherscanApiKey) {
    // Non-fatal: a deploy without the key provisioned still succeeds; verification is just skipped.
    console.warn('⚠️  ETHERSCAN_API_KEY is not set — skipping contract verification (non-fatal).');
    process.exit(0);
  }

  const deployments = parseManifest(readFileSync(manifestPath, 'utf8'));
  if (deployments.length === 0) {
    console.warn('⚠️  Verification manifest is empty — nothing to verify.');
    process.exit(0);
  }

  console.log(`Verifying ${deployments.length} contract(s) on ${chain} from ${foundryRoot}\n`);
  const results: VerifyResult[] = [];
  for (const deployment of deployments) {
    process.stdout.write(`• ${deployment.name} (${deployment.address}) … `);
    const result = verifyOne(deployment, { chain, foundryRoot, etherscanApiKey });
    results.push(result);
    console.log(result.status === 'failed' ? `FAILED\n${result.detail}\n` : result.status);
  }

  console.log('\n── Verification summary ──');
  for (const r of results) {
    const url = explorerAddressUrl(chain, r.deployment.address);
    const suffix = url ? ` — ${url}` : '';
    const mark = r.status === 'failed' ? '✗' : '✓';
    console.log(`${mark} ${r.deployment.name} (${r.status})${suffix}`);
  }

  const failures = results.filter(r => r.status === 'failed');
  if (failures.length > 0) {
    console.error(`\n${failures.length}/${results.length} contract(s) failed verification.`);
    process.exit(strict ? 1 : 0);
  }
  console.log(`\nAll ${results.length} contract(s) verified.`);
}

try {
  main();
} catch (err) {
  // Misconfiguration (missing/malformed manifest). Surface a clean message and exit nonzero; in
  // cd-dev the step is `continue-on-error`, so this still can't break the deploy.
  console.error(`verify-contracts: ${(err as Error).message}`);
  process.exit(1);
}
