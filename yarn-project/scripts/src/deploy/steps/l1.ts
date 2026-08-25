import { createAztecNodeClient } from '@aztec/aztec.js/node';
import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import {
  DepositSubsidyManagerAbi,
  DepositSubsidyManagerBytecode,
  deployContract,
  deployRegistrationController,
  readDomainOwner,
  setRegistrationController,
} from '@oxide/l1-contracts';

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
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
 * the deployed addresses, and `--verify` re-runs explorer verification alone from the recorded
 * addresses, with no broadcast.
 *
 * Withdrawal subsidy-manager pricing: `--pricing-config <path>` points at a JSON of decimal-wei fields
 * (see `PRICING_ENV` in `./config.ts`). Test envs fall back to the committed `deploy/pricing/testnet.json`;
 * prod requires the flag — the forge script's env defaults are all-zero, which deploys a manager that can
 * never pay a subsidy.
 *
 * FPC funding: the beneficiary (the bytes32 L2 address the FPCFunder deposits fee juice to) is a per-version
 * seed input (`seed --fpc-beneficiary`, SSM `fpc-beneficiary`); the portal's funding cut comes from the
 * deployment env profile. The funder's swap route is fixed in code per chain and no route env vars are read:
 * FPCFunderDAI hardcodes the mainnet router and the ETH/AZTEC pool key; FPCFunderTestnet hardcodes the
 * Sepolia router and the fee-asset v4 pool key (2500/25/no hooks) — only the token differs per environment.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');
/** Pricing preset test deployment envs deploy with when no --pricing-config is passed. */
const TESTNET_PRICING = path.join(REPO_ROOT, 'deploy', 'pricing', 'testnet.json');
const FORGE_SCRIPT = 'script/DeployOxide.s.sol:DeployOxide';
/** Where DeployOxide.s.sol writes its address manifest (relative to L1_DIR). */
const WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT = 'script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager';
const MANIFEST_REL = 'out/oxide-deploy-manifest.json';

/** Registration-by-deposit terms (18-dec fee-token units); `--registration-min` / `--registration-fee` override. */
const DEFAULT_REGISTRATION_MIN = 10n * 10n ** 18n;
const DEFAULT_REGISTRATION_FEE = 1n * 10n ** 18n;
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
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(process.argv);
  const version = opts?.version ?? parseStringFlag(process.argv, 'version');
  const force = opts?.force ?? process.argv.includes('--force');
  const plan = opts?.plan ?? process.argv.includes('--plan');
  const autoYes = process.argv.includes('--yes');

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const profile = profileFor(deploymentEnv);
  if (profile.l1Token === 'seeded' && !parseStringFlag(process.argv, 'pricing-config')) {
    throw new Error(
      `01-l1: --pricing-config is required on '${deploymentEnv}' — subsidy pricing is a governance choice.`,
    );
  }
  const pricingConfigEnv = readPricingConfigEnv(
    process.argv,
    profile.l1Token === 'deploy-test' ? TESTNET_PRICING : undefined,
  );
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);

  if (process.argv.includes('--verify')) {
    ensureBuilt();
    await verifyRecorded(state, version);
    return;
  }

  if (!force && !plan && (await state.hasPortal())) {
    console.log(`Portal for '${version}' already deployed: ${await state.getPortal()}`);
    console.log('Re-deploy with --force, or re-run explorer verification with --verify.');
    return;
  }

  ensureBuilt();

  // Resolve every input from version + shared SSM and Secrets Manager.
  const [
    token,
    certManager,
    nitroValidator,
    priceFeed,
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
    state.chainId(),
    state.aztecNodeUrl(),
    state.rollupVersionPin(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    state.fpcBeneficiary(),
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
    OXIDE_FPC_BENEFICIARY: fpcBeneficiary,
    OXIDE_FPC_FUNDING_CUT: profile.fpcFundingCut,
    OXIDE_MANIFEST_PATH: MANIFEST_REL,
  };
  if (etherscanKey) {
    forgeEnv.ETHERSCAN_API_KEY = etherscanKey;
  }

  if (plan) {
    // Simulate as the real deployer so owner-only calls in the script (setDepositConfig) pass.
    const deployer = privateKeyToAccount((await state.deployerKey()) as `0x${string}`).address;
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? deployer;
    console.error('== Simulation (no broadcast) ==');
    execFileSync('forge', ['script', FORGE_SCRIPT, '--rpc-url', 'l1', '--sender', forgeEnv.OXIDE_OWNER], {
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

  // Ephemeral deployer keystore + funding guard.
  const ks = importDeployerKeystore(await state.deployerKey());
  try {
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? ks.address;

    const client = createPublicClient({ transport: http(l1RpcUrl) });
    const balance = await client.getBalance({ address: ks.address as `0x${string}` });
    if (balance === 0n) {
      throw new Error(`deployer ${ks.address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`);
    }
    // Both forge scripts read OXIDE_POST_DEPLOY_OWNER from the inherited env; name it here so the operator sees
    // where the subsidy managers land before signing, and sees that they stay put when the var is unset.
    const postDeployOwner = process.env.OXIDE_POST_DEPLOY_OWNER;
    console.error(
      `Ready to deploy the '${version}' L1 tuple: deployer/owner=${ks.address} (balance ${balance} wei); ` +
        `subsidy managers end up owned by ${postDeployOwner ?? `${forgeEnv.OXIDE_OWNER} (OXIDE_POST_DEPLOY_OWNER unset)`}`,
    );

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

    // --sender pins the script-frame msg.sender to the keystore signer: the deploy scripts read
    // msg.sender inside startBroadcast for deploy-time owners, and without the flag forge leaves it
    // at its default sender while the broadcast txs sign as the keystore — owner-only config reverts.
    const broadcastArgs = (script: string, env: NodeJS.ProcessEnv) =>
      execFileSync(
        'forge',
        [
          'script',
          script,
          '--rpc-url',
          'l1',
          '--sender',
          ks.address,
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

    console.error('== Broadcast: withdrawal subsidy manager ==');
    broadcastArgs(WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT, {
      ...forgeEnv,
      ...pricingConfigEnv,
      OXIDE_PORTAL: manifest.portal,
      OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH: SUBSIDY_MANAGER_MANIFEST_REL,
    });
    const withdrawalSubsidyManager = readWithdrawalSubsidyManager();

    await state.setPortal(manifest.portal);
    await state.setPool(manifest.pool);
    await state.setDepositSubsidyManager(manifest.depositSubsidyManager);
    await state.setWithdrawalSubsidyManager(withdrawalSubsidyManager);
    await state.setOperationExecutor(manifest.operationExecutor);
    await state.setFirstProverProofSubmitter(manifest.firstProverProofSubmitter);
    await state.setFpcFunder(manifest.fpcFunder);
    await state.setVerifiers({
      frozenNotes: manifest.frozenNotes,
      frozenDeposit: manifest.frozenDeposit,
      unprocessedDeposit: manifest.unprocessedDeposit,
    });
    // Cache the resolved Aztec deployment the portal was bound to, so later steps read the rollup version
    // from here rather than re-resolving and risking mid-deploy drift.
    await state.setAztecDeployment(aztecDeployment);

    console.error('== Deploy: registration controller ==');
    const registrationController = await deployRegistrationByDeposit(state, {
      chainId,
      l1RpcUrl,
      token: token as Address,
      priceFeed: priceFeed as Address,
      portal: manifest.portal as Address,
      pool: manifest.pool as Address,
      fpcFunder: manifest.fpcFunder as Address,
    });
    await state.setRegistrationController(registrationController);

    // Pin the proven L2 checkpoint at deploy time so a watcher on a fresh state database can start here.
    // Skip while nothing is proven.
    const provenCheckpoint = Number(await createAztecNodeClient(aztecNodeUrl).getCheckpointNumber('proven'));
    if (provenCheckpoint >= 1) {
      await state.setDeploymentStartCheckpoint(provenCheckpoint);
    }

    console.error(
      `\nL1 tuple deployed for '${version}': portal=${manifest.portal} ` +
        `depositSubsidyManager=${manifest.depositSubsidyManager} ` +
        `withdrawalSubsidyManager=${withdrawalSubsidyManager} frozenNotes=${manifest.frozenNotes} ` +
        `frozenDeposit=${manifest.frozenDeposit} unprocessedDeposit=${manifest.unprocessedDeposit} ` +
        `operationExecutor=${manifest.operationExecutor} registrationController=${registrationController}`,
    );

    if (etherscanKey && chainId !== '31337') {
      verifyContracts(forgeEnv, chainId, { ...manifest, withdrawalSubsidyManager });
    } else {
      console.error('No Etherscan key or local dev chain — skipping source verification.');
    }
  } finally {
    ks.cleanup();
  }
}

/**
 * Registration by deposit: deploy the version's RegistrationController (plus its dedicated, never-funded
 * DepositSubsidyManager — `relayedDeposit` requires a nonzero manager, and an unfunded one quotes a zero subsidy)
 * and point `AccountRegistry.registrationController` at it. The pointer move is a domain-owner call: it is sent
 * from the hot domain-owner EOA when that EOA still owns the registry, and printed as a manual instruction when
 * ownership has moved (e.g. to a multisig).
 */
async function deployRegistrationByDeposit(
  state: VersionState,
  inputs: {
    chainId: string;
    l1RpcUrl: string;
    token: Address;
    priceFeed: Address;
    portal: Address;
    pool: Address;
    fpcFunder: Address;
  },
): Promise<Address> {
  const [accountRegistry, depositFeeStore, deployerKey] = await Promise.all([
    state.accountRegistry(),
    state.depositFeeStore(),
    state.deployerKey(),
  ]);
  const registrationMin = BigInt(parseStringFlag(process.argv, 'registration-min') ?? DEFAULT_REGISTRATION_MIN);
  const registrationFee = BigInt(parseStringFlag(process.argv, 'registration-fee') ?? DEFAULT_REGISTRATION_FEE);

  const chain = createEthereumChain([inputs.l1RpcUrl], Number(inputs.chainId)).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(inputs.l1RpcUrl), ccipRead: false });
  const deployer = privateKeyToAccount(deployerKey as Hex);
  const wallet = createWalletClient({ account: deployer, chain, transport: http(inputs.l1RpcUrl) });

  const dedicatedSubsidyManager = await deployContract(
    wallet,
    publicClient,
    DepositSubsidyManagerAbi as any,
    DepositSubsidyManagerBytecode,
    [deployer.address, inputs.portal, inputs.priceFeed],
  );
  const registrationController = await deployRegistrationController(wallet, publicClient, {
    accountRegistry: accountRegistry as Address,
    pool: inputs.pool,
    feeToken: inputs.token,
    registrationMin,
    registrationFee,
    subsidyManager: dedicatedSubsidyManager,
    depositFeeStore: depositFeeStore as Address,
    feeRecipient: inputs.fpcFunder,
  });

  const currentOwner = await readDomainOwner(publicClient, accountRegistry as Address);
  const hotOwner = privateKeyToAccount((await state.domainOwnerKey()) as Hex);
  if (currentOwner.toLowerCase() === hotOwner.address.toLowerCase()) {
    console.error(`Pointing AccountRegistry.registrationController at ${registrationController}...`);
    const ownerWallet = createWalletClient({ account: hotOwner, chain, transport: http(inputs.l1RpcUrl) });
    await setRegistrationController(ownerWallet, publicClient, accountRegistry as Address, registrationController);
  } else {
    console.error(
      `AccountRegistry.domainOwner is ${currentOwner}, not the hot signing EOA — have it call ` +
        `setRegistrationController(${registrationController}) on ${accountRegistry} to activate the controller.`,
    );
  }
  return registrationController;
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
    throw new Error('no Etherscan API key (secret oxide/<deployment-env>/etherscan-api-key).');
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

runAsScript(import.meta.url, run);
