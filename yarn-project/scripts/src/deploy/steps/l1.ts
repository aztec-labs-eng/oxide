import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';

import { isAwsEnv, parseEnvFlag, parseStringFlag } from '../../lib/aws_env.js';
import { runAsScript } from '../../lib/entrypoint.js';
import { VersionState } from '../../lib/state.js';
import type { StepOpts } from '../cli_args.js';
import { chainGuard } from '../guards.js';
import { importDeployerKeystore } from '../keystore.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';
import { readPricingConfigEnv } from './config.js';

/**
 * The `01-l1` step — one version's L1 tuple. Deploy its refund verifiers + OxidePortal in forge
 * (DeployOxide.s.sol), then record their addresses in version SSM.
 *
 * The TS owns input resolution (shared L1 handles + the version's seed inputs + secrets, all from
 * `VersionState`), the Aztec-deployment discovery, the chain + funding guards, and the state writes.
 * forge owns the broadcast and writes a typed address manifest this reads back — no console grepping.
 *
 * Idempotent on `portal`: a no-op once set, unless --force. Broadcast and explorer verification are
 * decoupled: the SSM write happens right after a successful broadcast, so a flaky verify never loses
 * the deployed addresses.
 *
 * Optional fixed-profit subsidy-manager pricing: pass `--pricing-config <path>` to a JSON of decimal-wei
 * fields (see `PRICING_ENV` in `./config.ts`) to override the deploy defaults; any omitted field keeps its default.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');
const FORGE_SCRIPT = 'script/DeployOxide.s.sol:DeployOxide';
/** Where DeployOxide.s.sol writes its address manifest (relative to L1_DIR). */
const FIXED_PROFIT_SUBSIDY_MANAGER_SCRIPT =
  'script/DeployOxidePortalFixedProfitSubsidyManager.s.sol:DeployOxidePortalFixedProfitSubsidyManager';
const MANIFEST_REL = 'out/oxide-deploy-manifest.json';
/** Where DeployOxidePortalFixedProfitSubsidyManager.s.sol writes its address manifest (relative to L1_DIR). */
const SUBSIDY_MANAGER_MANIFEST_REL = 'out/oxide-subsidy-manager-manifest.json';

interface DeployManifest {
  portal: string;
  pool: string;
  frozenNotes: string;
  frozenDeposit: string;
  unprocessedDeposit: string;
}

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const autoYes = process.argv.includes('--yes');
  const pricingConfigEnv = readPricingConfigEnv(process.argv);

  if (!isAwsEnv(env)) {
    throw new Error(`01-l1: requires an AWS env (dev/staging), got --env ${env}.`);
  }
  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const state = VersionState.forEnv(env, version);

  if (!force && !plan && (await state.hasPortal())) {
    console.log(`Portal for '${version}' already deployed: ${await state.getPortal()}`);
    console.log('Re-deploy with --force.');
    return;
  }

  ensureBuilt();

  // Resolve every input from version + shared SSM and Secrets Manager.
  const [token, certManager, nitroValidator, chainId, aztecNodeUrl, pin, l1RpcUrl, etherscanKey] = await Promise.all([
    state.token(),
    state.certManager(),
    state.nitroValidator(),
    state.chainId(),
    state.aztecNodeUrl(),
    state.rollupVersionPin(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
  ]);

  // Discover the Aztec deployment from the version's node (enforces the rollup-version pin if set).
  const aztecDeployment = await resolveAztecDeployment(aztecNodeUrl, pin || undefined);

  // Chain-id guard against the L1 RPC we'll broadcast to.
  await chainGuard(state, l1RpcUrl);

  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} rollupVer=${aztecDeployment.rollupVersion}${pin ? ' (pinned)' : ''}`,
  );

  const forgeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    L1_RPC_URL: l1RpcUrl,
    OXIDE_TOKEN: token,
    OXIDE_CERT_MANAGER: certManager,
    OXIDE_NITRO_VALIDATOR: nitroValidator,
    OXIDE_REGISTRY: aztecDeployment.registry,
    OXIDE_ROLLUP_VERSION: aztecDeployment.rollupVersion,
    OXIDE_MANIFEST_PATH: MANIFEST_REL,
  };
  if (etherscanKey) {
    forgeEnv.ETHERSCAN_API_KEY = etherscanKey;
  }

  if (plan) {
    console.error('== Simulation (no broadcast) ==');
    execFileSync('forge', ['script', FORGE_SCRIPT, '--rpc-url', 'l1'], {
      cwd: L1_DIR,
      env: forgeEnv,
      stdio: 'inherit',
    });
    console.error(
      '--plan: would broadcast DeployOxide then DeployOxidePortalFixedProfitSubsidyManager, ' +
        'and record portal + subsidy managers + verifiers + aztec deployment. No txs, no SSM writes.',
    );
    return;
  }

  // Ephemeral deployer keystore + funding guard.
  const ks = importDeployerKeystore(await state.deployerKey());
  try {
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? ks.address;

    const client = createPublicClient({ transport: http(l1RpcUrl) });
    const balance = await client.getBalance({ address: ks.address as `0x${string}` });
    if (balance === 0n) {
      throw new Error(`deployer ${ks.address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`);
    }
    console.error(`Ready to deploy the '${version}' L1 tuple: deployer/owner=${ks.address} (balance ${balance} wei)`);

    if (!autoYes && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const reply = await rl.question(`Broadcast to chain ${chainId}? Type '${version}' to proceed: `);
        if (reply !== version) {
          throw new Error(`aborted (got '${reply}').`);
        }
      } finally {
        rl.close();
      }
    }

    const broadcastArgs = (script: string, env: NodeJS.ProcessEnv) =>
      execFileSync(
        'forge',
        [
          'script',
          script,
          '--rpc-url',
          'l1',
          '--keystore',
          ks.keystoreFile,
          '--password-file',
          ks.passwordFile,
          '--broadcast',
        ],
        { cwd: L1_DIR, env, stdio: 'inherit' },
      );

    console.error('== Broadcast: portal ==');
    broadcastArgs(FORGE_SCRIPT, forgeEnv);
    const manifest = readManifest();

    console.error('== Broadcast: fixed-profit subsidy manager ==');
    broadcastArgs(FIXED_PROFIT_SUBSIDY_MANAGER_SCRIPT, {
      ...forgeEnv,
      ...pricingConfigEnv,
      OXIDE_PORTAL: manifest.portal,
      OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH: SUBSIDY_MANAGER_MANIFEST_REL,
    });
    const subsidyManager = readSubsidyManager();

    await state.setPortal(manifest.portal);
    await state.setPool(manifest.pool);
    await state.setSubsidyManager(subsidyManager);
    await state.setVerifiers({
      frozenNotes: manifest.frozenNotes,
      frozenDeposit: manifest.frozenDeposit,
      unprocessedDeposit: manifest.unprocessedDeposit,
    });
    // Cache the resolved Aztec deployment the portal was bound to, so later steps read the rollup version
    // from here rather than re-resolving and risking mid-deploy drift.
    await state.setAztecDeployment(aztecDeployment);

    console.error(
      `\nL1 tuple deployed for '${version}': portal=${manifest.portal} subsidyManager=${subsidyManager} ` +
        `frozenNotes=${manifest.frozenNotes} frozenDeposit=${manifest.frozenDeposit} ` +
        `unprocessedDeposit=${manifest.unprocessedDeposit}`,
    );

    if (etherscanKey && chainId !== '31337') {
      verifyContracts(forgeEnv, chainId, manifest, subsidyManager);
    } else {
      console.error('No Etherscan key or local dev chain — skipping source verification.');
    }
  } finally {
    ks.cleanup();
  }
}

function ensureBuilt(): void {
  const generated = path.join(L1_DIR, 'src/generated/FrozenNotesRefundVerifier.sol');
  if (!existsSync(generated)) {
    throw new Error('generated verifiers missing — run the build first.');
  }
  if (!existsSync(path.join(L1_DIR, 'out'))) {
    throw new Error('forge artifacts missing — run the build first.');
  }
}

function readManifest(): DeployManifest {
  const manifestPath = path.join(L1_DIR, MANIFEST_REL);
  let parsed: Partial<DeployManifest>;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<DeployManifest>;
  } catch (err: unknown) {
    throw new Error(`could not read deploy manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  for (const field of ['portal', 'pool', 'frozenNotes', 'frozenDeposit', 'unprocessedDeposit'] as const) {
    if (!parsed[field] || !/^0x[0-9a-fA-F]{40}$/.test(parsed[field]!)) {
      throw new Error(`deploy manifest ${manifestPath} missing/invalid '${field}': ${parsed[field]}`);
    }
  }
  return parsed as DeployManifest;
}

/** Read the fixed-profit subsidy manager address DeployOxidePortalFixedProfitSubsidyManager.s.sol wrote. */
function readSubsidyManager(): string {
  const manifestPath = path.join(L1_DIR, SUBSIDY_MANAGER_MANIFEST_REL);
  let subsidyManager: string | undefined;
  try {
    subsidyManager = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { subsidyManager?: string }).subsidyManager;
  } catch (err: unknown) {
    throw new Error(`could not read subsidy-manager manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  if (!subsidyManager || !/^0x[0-9a-fA-F]{40}$/.test(subsidyManager)) {
    throw new Error(`subsidy-manager manifest ${manifestPath} missing/invalid 'subsidyManager': ${subsidyManager}`);
  }
  return subsidyManager;
}

/** Best-effort explorer verification — non-fatal; re-run the step to retry. */
function verifyContracts(
  forgeEnv: NodeJS.ProcessEnv,
  chainId: string,
  manifest: DeployManifest,
  subsidyManager: string,
): void {
  console.error('== Verify (best-effort; re-run this step to retry) ==');
  const targets: Array<[string, string]> = [
    [manifest.portal, 'src/core/OxidePortal.sol:OxidePortal'],
    [subsidyManager, 'src/periphery/OxidePortalFixedProfitSubsidyManager.sol:OxidePortalFixedProfitSubsidyManager'],
    [manifest.frozenNotes, 'src/generated/FrozenNotesRefundVerifier.sol:HonkVerifier'],
    [manifest.frozenDeposit, 'src/generated/FrozenDepositRefundVerifier.sol:HonkVerifier'],
    [manifest.unprocessedDeposit, 'src/generated/UnprocessedDepositRefundVerifier.sol:HonkVerifier'],
  ];
  for (const [address, contract] of targets) {
    try {
      execFileSync(
        'forge',
        [
          'verify-contract',
          address,
          contract,
          '--chain',
          chainId,
          '--rpc-url',
          'l1',
          '--guess-constructor-args',
          '--watch',
        ],
        { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' },
      );
    } catch {
      console.error(`  WARNING: verification of ${contract} @ ${address} did not complete.`);
    }
  }
}

runAsScript(import.meta.url, run);
