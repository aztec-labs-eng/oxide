import { createAztecNodeClient } from '@aztec/aztec.js/node';

import { approvalFor } from '@oxide/deploy-lib/approval.js';
import { deployerAddress } from '@oxide/deploy-lib/deployer_account.js';
import { parseEnvFlag, parseStringFlag } from '@oxide/deploy-lib/env.js';
import { profileFor } from '@oxide/deploy-lib/env_profile.js';
import { isUnfunded } from '@oxide/deploy-lib/funding.js';
import { type Ledger, type VersionLedgerTask, versionLedger } from '@oxide/deploy-lib/ledger.js';
import type { Precondition } from '@oxide/deploy-lib/preconditions.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http } from 'viem';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { chainGuard } from '../guards.js';
import { importDeployerKeystore } from '../keystore.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';
import { requireFpcBeneficiary } from '../claim_fpc_env.js';
import { readPricingConfigEnv } from './config.js';

/**
 * The `portal-contracts` step — one version's L1 tuple. Deploy its refund verifiers + OxidePortal in forge
 * (DeployOxide.s.sol), then record their addresses in version SSM.
 *
 * The TS owns input resolution (shared L1 handles + the version's seed inputs + secrets, all from
 * `VersionState`), the Aztec-deployment discovery, the chain + funding guards, and the state writes.
 * forge owns the broadcast and writes a typed address manifest this reads back — no console grepping.
 *
 * Two ledgered tasks, one per broadcast: `deploy-portal` and `deploy-withdrawal-subsidy-manager`. Each is gated
 * on its own ledger record rather than on a published address, so a run that dies between the two broadcasts
 * re-runs only the one that did not finish. `--verify` re-runs explorer verification alone from the recorded
 * addresses, with no broadcast.
 *
 * Withdrawal subsidy-manager pricing: `--pricing-config <path>` points at a JSON of decimal-wei fields
 * (see `PRICING_ENV` in `./config.ts`). Test envs fall back to the committed `deploy/config/pricing.testnet.json`;
 * prod requires the flag — the forge script's env defaults are all-zero, which deploys a manager that can
 * never pay a subsidy.
 *
 * FPC funding: the beneficiary (the bytes32 L2 address the FPCFunder deposits fee juice to) is the env's
 * counterfactual ClaimFPC, derived once by `resolver contracts --only publish-contracts` and re-checked
 * here against the live constants — `FPCFunder.L2_BENEFICIARY` is immutable, so a stale value strands the
 * funder for the life of the version. The portal's funding cut comes from the env profile. The funder's swap route is fixed in code per chain and no route env vars are read:
 * FPCFunderDAI hardcodes the mainnet router and the ETH/AZTEC pool key; FPCFunderTestnet hardcodes the
 * Sepolia router and the fee-asset v4 pool key (2500/25/no hooks) — only the token differs per environment.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');
/** Pricing preset test envs deploy with when no --pricing-config is passed. */
const TESTNET_PRICING = path.join(REPO_ROOT, 'deploy', 'config', 'pricing.testnet.json');
const FORGE_SCRIPT = 'script/DeployOxide.s.sol:DeployOxide';
/** Where DeployOxide.s.sol writes its address manifest (relative to L1_DIR). */
const WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT = 'script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager';
/** Forge keys its broadcast records by script file name, not by the `file:contract` target. */
const FORGE_SCRIPT_FILE = 'DeployOxide.s.sol';
const WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT_FILE = 'DeployWithdrawalSubsidyManager.s.sol';
const MANIFEST_REL = 'out/oxide-deploy-manifest.json';
/** Where DeployWithdrawalSubsidyManager.s.sol writes its address manifest (relative to L1_DIR). */
const SUBSIDY_MANAGER_MANIFEST_REL = 'out/oxide-subsidy-manager-manifest.json';

interface DeployManifest {
  portal: string;
  pool: string;
  /** The DepositSubsidyManager DeployOxide deploys alongside the portal. */
  depositSubsidyManager: string;
  frozenNotes: string;
  frozenDeposit: string;
  unprocessedDeposit: string;
  /** The permissionless executor relayers submit broadcast L1 operations through. */
  operationExecutor: string;
  /** The submitter prover nodes target so a proof captures first-prover status in the Pool. */
  firstProverProofSubmitter: string;
  /** The FPCFunder the portal skims its FPC funding cut to. */
  fpcFunder: string;
}

/** Explorer-verification targets: DeployOxide's manifest plus the separately-deployed withdrawal subsidy manager. */
type VerifyManifest = Partial<DeployManifest> & { withdrawalSubsidyManager?: string };

export async function run(opts?: StepOpts): Promise<void> {
  const env = opts?.env ?? parseEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const approved = opts?.approved ?? (approvalFor(env) === 'auto' || process.argv.includes('--yes'));

  if (!version) {
    throw new Error(`--env ${env} requires --version <v> (per-version SSM scope, e.g. --version v4).`);
  }
  const profile = profileFor(env);
  if (profile.l1Token === 'seeded' && !parseStringFlag(process.argv, 'pricing-config')) {
    throw new Error(
      `portal-contracts: --pricing-config is required on '${env}' — subsidy pricing is a governance choice.`,
    );
  }
  const pricingConfigEnv = readPricingConfigEnv(
    process.argv,
    profile.l1Token === 'deploy-test' ? TESTNET_PRICING : undefined,
  );
  const state = VersionState.forEnv(env, version);

  if (process.argv.includes('--verify')) {
    ensureBuilt();
    await verifyRecorded(state, version);
    return;
  }

  const ledger = versionLedger(state);
  ensureBuilt();

  // Resolve every input from version + shared SSM and Secrets Manager.
  const [
    token,
    certManager,
    nitroValidator,
    priceFeed,
    accountRegistry,
    chainId,
    aztecNodeUrl,
    pin,
    l1RpcUrl,
    etherscanKey,
    fpcBeneficiary,
  ] = await Promise.all([
    state.token(),
    state.certManager(),
    state.nitroValidator(),
    state.priceFeed(),
    state.accountRegistry(),
    state.chainId(),
    state.aztecNodeUrl(),
    state.rollupVersionPin(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    requireFpcBeneficiary(env),
  ]);

  // Discover the Aztec deployment from the version's node (enforces the rollup-version pin if set).
  const aztecDeployment = await resolveAztecDeployment(aztecNodeUrl, pin || undefined);

  // Chain-id guard against the L1 RPC we'll broadcast to.
  await chainGuard(state, l1RpcUrl);

  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} priceFeed=${priceFeed} rollupVer=${aztecDeployment.rollupVersion}` +
      `${pin ? ' (pinned)' : ''}`,
  );

  const forgeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    L1_RPC_URL: l1RpcUrl,
    OXIDE_TOKEN: token,
    OXIDE_CERT_MANAGER: certManager,
    OXIDE_NITRO_VALIDATOR: nitroValidator,
    OXIDE_PRICE_FEED: priceFeed,
    OXIDE_REGISTRY: aztecDeployment.registry,
    OXIDE_ROLLUP_VERSION: aztecDeployment.rollupVersion,
    OXIDE_ACCOUNT_REGISTRY: accountRegistry,
    OXIDE_FPC_BENEFICIARY: fpcBeneficiary,
    OXIDE_FPC_FUNDING_CUT: profile.fpcFundingCut,
    OXIDE_MANIFEST_PATH: MANIFEST_REL,
  };
  if (etherscanKey) {
    forgeEnv.ETHERSCAN_API_KEY = etherscanKey;
  }

  if (plan) {
    // Simulate as the real deployer so owner-only calls in the script (setDepositConfig) pass. Only
    // the address is needed, so take the published one when it exists rather than reading the key.
    const owner = process.env.OXIDE_OWNER ?? (await deployerAddress(state));
    forgeEnv.OXIDE_OWNER = owner;
    console.error('== Simulation (no broadcast) ==');
    execFileSync('forge', ['script', FORGE_SCRIPT, '--rpc-url', 'l1', '--sender', owner], {
      cwd: L1_DIR,
      env: forgeEnv,
      stdio: 'inherit',
    });
    console.error(
      '--plan: would broadcast DeployOxide then DeployWithdrawalSubsidyManager, ' +
        'and record portal + subsidy managers + verifiers + aztec deployment. No txs, no SSM writes.',
    );
    return;
  }

  // Deployer signer (KMS when the key is provisioned, ephemeral keystore otherwise) + funding guard.
  const signer = await resolveDeployerSigner(state);
  try {
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? signer.address;
    Object.assign(forgeEnv, signer.env);

    const owner = forgeEnv.OXIDE_OWNER;
    const portalInputs = {
      chainId,
      token,
      certManager,
      nitroValidator,
      priceFeed,
      accountRegistry,
      fpcBeneficiary,
      fpcFundingCut: profile.fpcFundingCut,
      rollupVersionPin: pin,
      owner,
    };
    if (!(await hasWork(ledger, portalInputs, chainId, owner, pricingConfigEnv, force))) {
      console.log(`Nothing to deploy for '${version}' — both L1 tasks are complete for these inputs.`);
      console.log('Re-deploy with --force, or re-run explorer verification with --verify.');
      return;
    }

    const client = createPublicClient({ transport: http(l1RpcUrl) });
    const balance = await client.getBalance({ address: signer.address as `0x${string}` });
    if (balance === 0n) {
      throw new Error(
        `deployer ${signer.address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`,
      );
    }
    // Both forge scripts read OXIDE_POST_DEPLOY_OWNER from the inherited env; name it here so the operator sees
    // where the subsidy managers land before signing, and sees that they stay put when the var is unset.
    const postDeployOwner = process.env.OXIDE_POST_DEPLOY_OWNER;
    console.error(
      `Ready to deploy the '${version}' L1 tuple: deployer/owner=${signer.address} via ${signer.kind} ` +
        `(balance ${balance} wei); ` +
        `subsidy managers end up owned by ${postDeployOwner ?? `${forgeEnv.OXIDE_OWNER} (OXIDE_POST_DEPLOY_OWNER unset)`}`,
    );

    // The step does not ask. Its entrypoint decided, per the env's approval policy, before anything ran.
    if (!approved) {
      throw new Error(
        `'${env}' requires an approval before broadcasting. Re-run through \`oxide version deploy\`, which asks, ` +
          'or pass --yes to take the decision yourself.',
      );
    }

    // --sender pins the script-frame msg.sender to the broadcasting signer: the deploy scripts read
    // msg.sender inside startBroadcast for deploy-time owners, and without the flag forge leaves it
    // at its default sender while the broadcast txs sign as the signer — owner-only config reverts.
    const broadcastArgs = (script: string, env: NodeJS.ProcessEnv) =>
      execFileSync(
        'forge',
        ['script', script, '--rpc-url', 'l1', '--sender', signer.address, ...signer.forgeArgs, '--broadcast'],
        { cwd: L1_DIR, env, stdio: 'inherit' },
      );

    const portalClaim = await ledger.claim('deploy-portal', portalInputs, { force });
    if (portalClaim) {
      console.error('== Broadcast: portal ==');
      broadcastArgs(FORGE_SCRIPT, forgeEnv);
      const manifest = readManifest();

      await state.setPortal(manifest.portal);
      await state.setPool(manifest.pool);
      await state.setDepositSubsidyManager(manifest.depositSubsidyManager);
      await state.setOperationExecutor(manifest.operationExecutor);
      await state.setFirstProverProofSubmitter(manifest.firstProverProofSubmitter);
      await state.setFpcFunder(manifest.fpcFunder);
      // Version provenance, not an input: a diff against the env record is how a stranded funder surfaces.
      await state.writeFpcBeneficiary(fpcBeneficiary);
      await state.setVerifiers({
        frozenNotes: manifest.frozenNotes,
        frozenDeposit: manifest.frozenDeposit,
        unprocessedDeposit: manifest.unprocessedDeposit,
      });
      // Cache the resolved Aztec deployment the portal was bound to, so later steps read the rollup version
      // from here rather than re-resolving and risking mid-deploy drift.
      await state.setAztecDeployment(aztecDeployment);

      // Pin the proven L2 checkpoint at deploy time so a watcher on a fresh state database can start here.
      // Skip while nothing is proven.
      const provenCheckpoint = Number(await createAztecNodeClient(aztecNodeUrl).getCheckpointNumber('proven'));
      if (provenCheckpoint >= 1) {
        await state.setDeploymentStartCheckpoint(provenCheckpoint);
      }

      await portalClaim.complete({
        ...manifest,
        aztecDeployment,
        broadcast: readBroadcastRecord(FORGE_SCRIPT_FILE, chainId),
      });
      console.error(`Portal deployed: ${manifest.portal} (run ${portalClaim.runId})`);
    } else {
      console.error('deploy-portal: already complete for these inputs — skipping.');
    }

    // The subsidy manager takes the portal as a constructor argument, so it reads the address from the task
    // that produced it rather than from a manifest file this run may not have written.
    const portal = await recordedPortal(ledger, state);
    const subsidyInputs = { ...definedEnv(pricingConfigEnv), portal, chainId, owner };
    const subsidyClaim = await ledger.claim('deploy-withdrawal-subsidy-manager', subsidyInputs, { force });
    if (subsidyClaim) {
      console.error('== Broadcast: withdrawal subsidy manager ==');
      broadcastArgs(WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT, {
        ...forgeEnv,
        ...pricingConfigEnv,
        OXIDE_PORTAL: portal,
        OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH: SUBSIDY_MANAGER_MANIFEST_REL,
      });
      const withdrawalSubsidyManager = readWithdrawalSubsidyManager();
      await state.setWithdrawalSubsidyManager(withdrawalSubsidyManager);
      await subsidyClaim.complete({
        withdrawalSubsidyManager,
        broadcast: readBroadcastRecord(WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT_FILE, chainId),
      });
      console.error(`Withdrawal subsidy manager deployed: ${withdrawalSubsidyManager} (run ${subsidyClaim.runId})`);
    } else {
      console.error('deploy-withdrawal-subsidy-manager: already complete for these inputs — skipping.');
    }

    console.error(`\nL1 tuple complete for '${version}': portal=${portal}`);

    if (etherscanKey && chainId !== '31337') {
      await verifyRecorded(state, version);
    } else {
      console.error('No Etherscan key or local dev chain — skipping source verification.');
    }
  } finally {
    signer.cleanup();
  }
}

/** True while either L1 task still has work, so an operator is only prompted when something will broadcast. */
async function hasWork(
  ledger: Ledger<VersionLedgerTask>,
  portalInputs: Record<string, string>,
  chainId: string,
  owner: string,
  pricingConfigEnv: NodeJS.ProcessEnv,
  force: boolean,
): Promise<boolean> {
  if (await ledger.pending('deploy-portal', portalInputs, { force })) {
    return true;
  }
  const portal = ((await ledger.outputs('deploy-portal')) as { portal?: string } | undefined)?.portal ?? '';
  const subsidyInputs = { ...definedEnv(pricingConfigEnv), portal, chainId, owner };
  return ledger.pending('deploy-withdrawal-subsidy-manager', subsidyInputs, { force });
}

/** The portal this version deployed, from the ledger and falling back to the published parameter. */
async function recordedPortal(ledger: Ledger<VersionLedgerTask>, state: VersionState): Promise<string> {
  const fromLedger = ((await ledger.outputs('deploy-portal')) as { portal?: string } | undefined)?.portal;
  const portal = fromLedger ?? (await state.getPortal());
  if (!portal) {
    throw new Error('no portal recorded — deploy-portal has not completed.');
  }
  return portal;
}

/** Drop unset variables so the hash covers the values that were actually passed to forge. */
function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

interface BroadcastTx {
  transactionType: string;
  contractName?: string;
  contractAddress?: string;
  hash?: string;
}

/**
 * Forge's own per-contract record of the run — every deployed contract with its address and transaction. Read
 * best-effort: a successful deploy is never failed because this forensic file is absent.
 */
function readBroadcastRecord(scriptFile: string, chainId: string): Record<string, unknown> | undefined {
  const recordPath = path.join(L1_DIR, 'broadcast', scriptFile, chainId, 'run-latest.json');
  try {
    const doc = JSON.parse(readFileSync(recordPath, 'utf8')) as {
      transactions?: BroadcastTx[];
      commit?: string;
      timestamp?: number;
    };
    return {
      commit: doc.commit,
      timestamp: doc.timestamp,
      contracts: (doc.transactions ?? [])
        .filter(t => t.transactionType === 'CREATE' || t.transactionType === 'CREATE2')
        .map(t => ({ name: t.contractName, address: t.contractAddress, txHash: t.hash })),
    };
  } catch {
    console.error(`  NOTE: no forge broadcast record at ${recordPath} — recording addresses only.`);
    return undefined;
  }
}

interface DeployerSigner {
  /** For `--sender` and the funding guard. */
  address: string;
  /** How it signs, for the pre-broadcast banner. */
  kind: string;
  /** Signing flags appended to every `forge script` broadcast. */
  forgeArgs: string[];
  /** Extra environment forge needs (the KMS key id; empty for the keystore). */
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

/**
 * Prefer the KMS deployer key when `30-keys` has published one for this env, and fall
 * back to the ephemeral keystore otherwise. Both paths are kept until the whole estate has moved,
 * so a sandbox rebuild runs either way and a KMS problem never blocks a deploy.
 *
 * forge signs against KMS natively with `--aws` + `AWS_KMS_KEY_ID` (present in the pinned v1.4.1),
 * so this path never materialises key material: no `cast wallet import`, no keystore on disk, and
 * the raw `portal-deployer-key` secret is not read at all.
 *
 * The address comes from SSM rather than from the key, because `--sender` is needed before any
 * signature exists. That makes the published address load-bearing: if it disagrees with the key,
 * forge simulates as one address and broadcasts as another, and the owner-only calls revert.
 */
async function resolveDeployerSigner(state: VersionState): Promise<DeployerSigner> {
  const keyArn = await state.signingKeyArn('deployer');
  if (keyArn) {
    const address = await state.signingKeyAddress('deployer');
    if (!address) {
      throw new Error(
        `${state.keyParam('deployer', 'arn')} is set but ${state.keyParam('deployer', 'address')} is not. ` +
          'Re-apply the 30-keys stack — the address is published with the ARN and --sender needs it.',
      );
    }
    return {
      address,
      kind: `KMS (${keyArn})`,
      forgeArgs: ['--aws'],
      env: { AWS_KMS_KEY_ID: keyArn },
      cleanup: () => {},
    };
  }

  const ks = importDeployerKeystore(await state.deployerKey());
  return {
    address: ks.address,
    kind: 'an ephemeral keystore',
    forgeArgs: ['--keystore', ks.keystoreFile, '--password-file', ks.passwordFile],
    env: {},
    cleanup: ks.cleanup,
  };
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
  for (const field of [
    'portal',
    'pool',
    'depositSubsidyManager',
    'frozenNotes',
    'frozenDeposit',
    'unprocessedDeposit',
    'operationExecutor',
    'fpcFunder',
  ] as const) {
    if (!parsed[field] || !/^0x[0-9a-fA-F]{40}$/.test(parsed[field]!)) {
      throw new Error(`deploy manifest ${manifestPath} missing/invalid '${field}': ${parsed[field]}`);
    }
  }
  return parsed as DeployManifest;
}

/** Read the withdrawal subsidy manager address DeployWithdrawalSubsidyManager.s.sol wrote. */
function readWithdrawalSubsidyManager(): string {
  const manifestPath = path.join(L1_DIR, SUBSIDY_MANAGER_MANIFEST_REL);
  let manager: string | undefined;
  try {
    manager = (JSON.parse(readFileSync(manifestPath, 'utf8')) as { withdrawalSubsidyManager?: string })
      .withdrawalSubsidyManager;
  } catch (err: unknown) {
    throw new Error(`could not read withdrawal-subsidy-manager manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  if (!manager || !/^0x[0-9a-fA-F]{40}$/.test(manager)) {
    throw new Error(
      `withdrawal-subsidy-manager manifest ${manifestPath} missing/invalid 'withdrawalSubsidyManager': ${manager}`,
    );
  }
  return manager;
}

/** Verify-only mode: explorer verification of the version's recorded addresses, no broadcast. */
async function verifyRecorded(state: VersionState, version: string): Promise<void> {
  const [
    chainId,
    l1RpcUrl,
    etherscanKey,
    portal,
    pool,
    depositSubsidyManager,
    withdrawalSubsidyManager,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    verifiers,
  ] = await Promise.all([
    state.chainId(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    state.getPortal(),
    state.getPool(),
    state.getDepositSubsidyManager(),
    state.getWithdrawalSubsidyManager(),
    state.getOperationExecutor(),
    state.getFirstProverProofSubmitter(),
    state.getFpcFunder(),
    state.getVerifiers(),
  ]);
  if (!portal) {
    throw new Error(`no portal recorded for '${version}' — deploy first.`);
  }
  if (chainId === '31337') {
    console.error('Local dev chain — nothing to verify.');
    return;
  }
  if (!etherscanKey) {
    throw new Error('no Etherscan API key (secret oxide/<env>/etherscan-api-key).');
  }
  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  verifyContracts(forgeEnv, chainId, {
    portal,
    pool,
    depositSubsidyManager,
    withdrawalSubsidyManager,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    ...verifiers,
  });
}

/** Best-effort explorer verification — non-fatal; re-run with --verify to retry. */
function verifyContracts(forgeEnv: NodeJS.ProcessEnv, chainId: string, manifest: VerifyManifest): void {
  console.error('== Verify (best-effort; re-run with --verify to retry) ==');
  const targets: Array<[keyof VerifyManifest, string]> = [
    ['portal', 'src/core/OxidePortal.sol:OxidePortal'],
    ['pool', 'src/periphery/Pool.sol:Pool'],
    ['depositSubsidyManager', 'src/periphery/DepositSubsidyManager.sol:DepositSubsidyManager'],
    ['withdrawalSubsidyManager', 'src/periphery/WithdrawalSubsidyManager.sol:WithdrawalSubsidyManager'],
    ['operationExecutor', 'src/periphery/OperationExecutor.sol:OperationExecutor'],
    ['firstProverProofSubmitter', 'src/periphery/FirstProverProofSubmitter.sol:FirstProverProofSubmitter'],
    // The deploy script picks the funder variant by chain: mainnet gets the code-fixed DAI route.
    [
      'fpcFunder',
      chainId === '1'
        ? 'src/periphery/fpc_funder/FPCFunderDAI.sol:FPCFunderDAI'
        : 'test/mocks/FPCFunderTestnet.sol:FPCFunderTestnet',
    ],
    ['frozenNotes', 'src/generated/FrozenNotesRefundVerifier.sol:HonkVerifier'],
    ['frozenDeposit', 'src/generated/FrozenDepositRefundVerifier.sol:HonkVerifier'],
    ['unprocessedDeposit', 'src/generated/UnprocessedDepositRefundVerifier.sol:HonkVerifier'],
  ];
  for (const [field, contract] of targets) {
    const address = manifest[field];
    if (!address) {
      console.error(`  NOTE: no ${field} recorded — skipping.`);
      continue;
    }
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

/** What must hold before this step broadcasts. All are also checked inline, since a balance can move. */
export function preconditions(opts: StepOpts): Precondition[] {
  const state = VersionState.forEnv(opts.env, opts.version!);
  return [
    {
      name: 'account-registry',
      producedBy: 'resolver:contracts',
      check: async () =>
        (await state.accountRegistry().catch(() => undefined))
          ? undefined
          : `no AccountRegistry for '${opts.env}' — the Pool binds it immutably.`,
    },
    {
      name: 'claim-fpc',
      producedBy: 'resolver:contracts',
      check: async () => {
        await requireFpcBeneficiary(opts.env);
        return undefined;
      },
    },
    {
      name: 'chain-id',
      producedBy: 'bootstrap:protocol',
      check: async () => {
        await chainGuard(state, await state.l1RpcUrl());
        return undefined;
      },
    },
    {
      name: 'deployer-funded',
      // Bootstrap publishes the signer handle. Funding is still an operator responsibility and is checked as
      // soon as that handle exists, before portal-contracts can broadcast.
      producedBy: 'bootstrap:protocol',
      check: async () => {
        const [rpcUrl, chainId, address] = await Promise.all([
          state.l1RpcUrl(),
          state.chainId(),
          deployerAddress(state),
        ]);
        return (await isUnfunded(rpcUrl, address))
          ? `deployer ${address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`
          : undefined;
      },
    },
  ];
}

runAsScript(import.meta.url, run);
