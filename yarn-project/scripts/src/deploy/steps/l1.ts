import { createEthereumChain } from '@aztec/ethereum/chain';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { l1PriorityFeeWei, withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { type RefundVerifiers, VersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, type PublicClient, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { FORGE } from '../foundry.js';
import { assertFpcBeneficiaryFresh, deriveClaimFpcAddress, readClaimFpcEligibility } from '../fpc_beneficiary.js';
import { allowlistFunder } from '../fpc_funder_allowlist.js';
import { chainGuard } from '../guards.js';
import { importDeployerKeystore } from '../keystore.js';
import { validateAztecDeployment } from '../resolve_aztec_deployment.js';
import { readPricingConfigEnv } from './config.js';
import { liveAztecDiscovery } from './deps.js';
import {
  type VerifyManifest,
  assertImplementationsBlessed,
  assertTupleBindings,
  linkedLibraries,
  verifyTargets,
} from './l1_verify.js';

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
 * FPC funding: the beneficiary (the bytes32 L2 address the FPCFunder deposits fee juice to) is the ClaimFPC
 * counterfactual, derived here from the deployment env's seeded `claim-fpc/*` inputs (class id, password hash,
 * salt) and written back as the version's `fpc-beneficiary` + `fpc-beneficiary-salt` so the manifest carries
 * the pair zkmoney deploys against. A salt whose address was already baked against a since-replaced
 * NameRegistry (or domain owner) is refused, because that ClaimFPC's one-shot configure is dead: seed a new
 * salt. The portal's funding cut comes from the deployment env profile. The funder's swap route is fixed in code per chain and no route env vars are read:
 * FPCFunderDAI hardcodes the mainnet router and the ETH/AZTEC pool key; FPCFunderTestnet hardcodes the
 * Sepolia router and the fee-asset v4 pool key (2500/25/no hooks) — only the token differs per environment.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const L1_DIR = path.join(REPO_ROOT, 'l1-contracts');
/** Pricing preset test deployment envs deploy with when no --pricing-config is passed. */
export const TESTNET_PRICING = path.join(REPO_ROOT, 'deploy', 'pricing', 'testnet.json');
const FORGE_SCRIPT = 'script/DeployOxide.s.sol:DeployOxide';
const WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT = 'script/DeployWithdrawalSubsidyManager.s.sol:DeployWithdrawalSubsidyManager';
/** The subdirectory of the forge broadcast directory that records the DeployOxide broadcast and its linked libraries. */
const BROADCAST_RECORD_REL = 'DeployOxide.s.sol';

/**
 * Where forge writes this run's address manifests and broadcast records, relative to `l1-contracts`. A live run
 * uses the project defaults. A rehearsal names a directory so its records never replace a live run's
 * (`fs_permissions` in foundry.toml limits script writes to `out`).
 */
function forgeOutputs(outDir?: string): {
  manifestRel: string;
  subsidyManagerManifestRel: string;
  broadcastRel: string;
  broadcastEnv?: { FOUNDRY_BROADCAST: string };
} {
  if (!outDir) {
    return {
      manifestRel: 'out/oxide-deploy-manifest.json',
      subsidyManagerManifestRel: 'out/oxide-subsidy-manager-manifest.json',
      broadcastRel: 'broadcast',
    };
  }
  if (path.isAbsolute(outDir) || outDir.split(/[\\/]/).includes('..')) {
    throw new Error(`forge output directory must be a relative name without '..', got '${outDir}'.`);
  }
  mkdirSync(path.join(L1_DIR, 'out', outDir), { recursive: true });
  return {
    manifestRel: path.posix.join('out', outDir, 'oxide-deploy-manifest.json'),
    subsidyManagerManifestRel: path.posix.join('out', outDir, 'oxide-subsidy-manager-manifest.json'),
    broadcastRel: path.posix.join('broadcast', outDir),
    broadcastEnv: { FOUNDRY_BROADCAST: path.posix.join('broadcast', outDir) },
  };
}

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
  /** This version's deposit-intent SIPA implementation, blessed on the env-level factory by the same broadcast. */
  depositSIPAImplementation: string;
  /** This version's registration-intent SIPA implementation, blessed alongside it. */
  registrationSIPAImplementation: string;
}

export async function run(opts?: StepOpts): Promise<void> {
  const argv = opts?.argv ?? process.argv;
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(argv);
  const version = opts?.version ?? parseStringFlag(argv, 'version');
  const force = opts?.force ?? argv.includes('--force');
  const plan = opts?.plan ?? argv.includes('--plan');
  const autoYes = argv.includes('--yes');
  const aztec = opts?.deps?.aztec ?? liveAztecDiscovery;
  const envState = opts?.deps?.envState ?? DeploymentEnvState.forDeploymentEnv(deploymentEnv);
  const out = forgeOutputs(opts?.deps?.forgeOutDir);

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const profile = profileFor(deploymentEnv);
  const state = opts?.deps?.versionState ?? VersionState.forDeploymentEnv(deploymentEnv, version);

  if (argv.includes('--verify')) {
    ensureBuilt();
    await verifyRecorded(state, version, out);
    return;
  }

  if (profile.l1Token === 'seeded' && !parseStringFlag(argv, 'pricing-config')) {
    throw new Error(
      `01-l1: --pricing-config is required on '${deploymentEnv}' — subsidy pricing is a governance choice.`,
    );
  }
  const pricingConfigEnv = readPricingConfigEnv(argv, profile.l1Token === 'deploy-test' ? TESTNET_PRICING : undefined);

  // The node check runs before every path that can send a transaction, the existing-portal allowlist included: the
  // node settles on this deployment env's L1, the rollup-version pin holds when set, and the registry is non-zero.
  const [chainId, aztecNodeUrl, aztecNodeApiKey, pin] = await Promise.all([
    state.chainId(),
    state.aztecNodeUrl(),
    state.aztecNodeApiKey(),
    state.rollupVersionPin(),
  ]);
  const aztecDeployment = validateAztecDeployment(await aztec.nodeInfo(aztecNodeUrl, aztecNodeApiKey), {
    deploymentEnv,
    chainId,
    rollupVersionPin: pin || undefined,
  });

  ensureBuilt();

  // Resolve every input from version + shared SSM and Secrets Manager.
  const [token, certManager, nitroValidator, priceFeed, nameRegistry, sipaFactory, l1RpcUrl, etherscanKey] =
    await Promise.all([
      state.token(),
      state.certManager(),
      state.nitroValidator(),
      state.priceFeed(),
      state.nameRegistry(),
      state.sipaFactory(),
      state.l1RpcUrl(),
      state.etherscanApiKey(),
    ]);

  // Chain-id guard against the L1 RPC we'll broadcast to.
  await chainGuard(state, l1RpcUrl);
  const client = createPublicClient({ transport: http(l1RpcUrl) });

  // A record is completed, never repeated: the portal broadcast runs only while no portal is recorded, the manager
  // broadcast only while no manager is recorded. Every recorded address must hold code, or the run stops here:
  // a record the chain does not confirm is an operator's call, not a redeploy. `--force` ignores the record.
  const recorded = force ? undefined : await readRecordedTuple(state);
  if (recorded) {
    await assertRecordedCode(client, version, recorded);
    await assertTupleBindings(client, recorded, token as Address);
  }
  const deployPortal = recorded === undefined;
  const deployManager = recorded?.withdrawalSubsidyManager === undefined;

  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} priceFeed=${priceFeed} sipaFactory=${sipaFactory} ` +
      `rollupVer=${aztecDeployment.rollupVersion}` +
      `${pin ? ' (pinned)' : ''}` +
      (recorded ? ` recorded portal=${recorded.portal}` : ''),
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
    OXIDE_NAME_REGISTRY: nameRegistry,
    // The environment's permanent factory. The script deploys this version's intent implementations against the
    // Pool it just created, then blesses them on this factory — which is owner-gated, and the owner is this same
    // deployer key.
    OXIDE_SIPA_FACTORY: sipaFactory,
    OXIDE_FPC_FUNDING_CUT: profile.fpcFundingCut,
    OXIDE_MANIFEST_PATH: out.manifestRel,
    ...(out.broadcastEnv ?? {}),
  };
  if (etherscanKey) {
    forgeEnv.ETHERSCAN_API_KEY = etherscanKey;
  }

  // Immutable all the way down (portal -> funder -> beneficiary), so this is the last point a beneficiary whose
  // ClaimFPC binds retired constants can be caught. A recorded portal already carries its beneficiary.
  const beneficiary = deployPortal ? await freshFpcBeneficiary(client, state, deploymentEnv, nameRegistry) : undefined;
  if (beneficiary) {
    forgeEnv.OXIDE_FPC_BENEFICIARY = beneficiary.address;
  }

  const broadcasts = [deployPortal && 'DeployOxide', deployManager && 'DeployWithdrawalSubsidyManager'].filter(
    (s): s is string => typeof s === 'string',
  );
  if (plan) {
    // Simulate as the real deployer so owner-only calls in the script (setDepositConfig) pass.
    const deployer = privateKeyToAccount((await state.deployerKey()) as `0x${string}`).address;
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? deployer;
    if (deployPortal) {
      console.error('== Simulation (no broadcast) ==');
      execFileSync(FORGE, ['script', FORGE_SCRIPT, '--rpc-url', 'l1', '--sender', forgeEnv.OXIDE_OWNER], {
        cwd: L1_DIR,
        env: forgeEnv,
        stdio: 'inherit',
      });
    }
    console.error(
      broadcasts.length
        ? `--plan: would broadcast ${broadcasts.join(' then ')} and record the result. No txs, no SSM writes.`
        : `--plan: the '${version}' L1 tuple is recorded and holds code; nothing to broadcast.`,
    );
    return;
  }

  // Ephemeral deployer keystore + funding guard.
  const ks = importDeployerKeystore(await state.deployerKey());
  try {
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? ks.address;
    if (broadcasts.length) {
      const balance = await client.getBalance({ address: ks.address as `0x${string}` });
      if (balance === 0n) {
        throw new Error(`deployer ${ks.address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`);
      }
      // Both forge scripts read OXIDE_POST_DEPLOY_OWNER from the inherited env; name it here so the operator sees
      // where the subsidy managers land before signing, and sees that they stay put when the var is unset.
      const postDeployOwner = process.env.OXIDE_POST_DEPLOY_OWNER;
      console.error(
        `Ready to broadcast ${broadcasts.join(' then ')} for '${version}': deployer/owner=${ks.address} ` +
          `(balance ${balance} wei); subsidy managers end up owned by ` +
          `${postDeployOwner ?? `${forgeEnv.OXIDE_OWNER} (OXIDE_POST_DEPLOY_OWNER unset)`}`,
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
    }

    // --sender pins the script-frame msg.sender to the keystore signer: the deploy scripts read
    // msg.sender inside startBroadcast for deploy-time owners, and without the flag forge leaves it
    // at its default sender while the broadcast txs sign as the keystore — owner-only config reverts.
    // forge sizes its max fee from the RPC's tip estimate, which can be 0 on a quiet mainnet; hand it both so the
    // priority floor never exceeds the max fee.
    const broadcastArgs = async (script: string, env: NodeJS.ProcessEnv): Promise<void> => {
      const priorityFee = await l1PriorityFeeWei(client);
      const maxFee = (await client.getBlock()).baseFeePerGas! * 2n + priorityFee;
      execFileSync(
        FORGE,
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
          '--priority-gas-price',
          priorityFee.toString(),
          '--with-gas-price',
          maxFee.toString(),
          '--broadcast',
        ],
        { cwd: L1_DIR, env, stdio: 'inherit' },
      );
    };

    let tuple: RecordedTuple;
    if (recorded) {
      tuple = recorded;
    } else {
      console.error('== Broadcast: portal ==');
      await broadcastArgs(FORGE_SCRIPT, forgeEnv);
      const manifest = readManifest(out.manifestRel);
      const libraries = readBroadcastLibraries(out.broadcastRel, chainId);
      // The record follows the broadcast at once: a failure in the manager broadcast below, or a process kill, must
      // not leave a mined portal with no record. The rerun then completes the manager against this record.
      await state.setPortal(manifest.portal);
      await state.setPool(manifest.pool);
      await state.setDepositSubsidyManager(manifest.depositSubsidyManager);
      await state.setOperationExecutor(manifest.operationExecutor);
      await state.setFirstProverProofSubmitter(manifest.firstProverProofSubmitter);
      await state.setDepositSIPAImplementation(manifest.depositSIPAImplementation);
      await state.setRegistrationSIPAImplementation(manifest.registrationSIPAImplementation);
      await state.setFpcFunder(manifest.fpcFunder);
      await state.writeFpcBeneficiary(beneficiary!.address, beneficiary!.salt);
      await state.recordFpcBeneficiaryBurn({
        beneficiary: beneficiary!.address,
        salt: beneficiary!.salt,
        portal: manifest.portal,
        fpcFunder: manifest.fpcFunder,
        version,
        nameRegistry: beneficiary!.eligibility.nameRegistry,
        domainOwner: beneficiary!.eligibility.domainOwner,
      });
      const verifiers = {
        frozenNotes: manifest.frozenNotes,
        frozenDeposit: manifest.frozenDeposit,
        unprocessedDeposit: manifest.unprocessedDeposit,
        libraries,
      };
      await state.setVerifiers(verifiers);
      if (force) {
        // A manager an earlier tuple recorded is bound to that tuple's portal; the record must not outlive it.
        await state.deleteVersionParam('withdrawal-subsidy-manager');
      }
      // Cache the resolved Aztec deployment the portal was bound to, so later steps read the rollup version
      // from here rather than re-resolving and risking mid-deploy drift.
      await state.setAztecDeployment(aztecDeployment);
      // Pin the proven L2 checkpoint at deploy time so a watcher on a fresh state database can start here.
      // Skip while nothing is proven.
      const provenCheckpoint = await aztec.provenCheckpoint(aztecNodeUrl, aztecNodeApiKey);
      if (provenCheckpoint >= 1) {
        await state.setDeploymentStartCheckpoint(provenCheckpoint);
      }
      tuple = { ...manifest, verifiers };
    }

    let withdrawalSubsidyManager = tuple.withdrawalSubsidyManager;
    if (withdrawalSubsidyManager === undefined) {
      console.error('== Broadcast: withdrawal subsidy manager ==');
      await broadcastArgs(WITHDRAWAL_SUBSIDY_MANAGER_SCRIPT, {
        ...forgeEnv,
        ...pricingConfigEnv,
        OXIDE_PORTAL: tuple.portal,
        OXIDE_SUBSIDY_MANAGER_MANIFEST_PATH: out.subsidyManagerManifestRel,
      });
      withdrawalSubsidyManager = readWithdrawalSubsidyManager(out.subsidyManagerManifestRel);
      await state.setWithdrawalSubsidyManager(withdrawalSubsidyManager);
    }

    console.error(
      `\nL1 tuple ${broadcasts.length ? 'deployed' : 'recorded'} for '${version}': portal=${tuple.portal} ` +
        `depositSubsidyManager=${tuple.depositSubsidyManager} ` +
        `withdrawalSubsidyManager=${withdrawalSubsidyManager} frozenNotes=${tuple.verifiers.frozenNotes} ` +
        `frozenDeposit=${tuple.verifiers.frozenDeposit} unprocessedDeposit=${tuple.verifiers.unprocessedDeposit} ` +
        `operationExecutor=${tuple.operationExecutor} ` +
        `depositSIPAImplementation=${tuple.depositSIPAImplementation} ` +
        `registrationSIPAImplementation=${tuple.registrationSIPAImplementation}`,
    );

    // The blessing is the half of the broadcast no address can show: an unblessed implementation still clones, and
    // the clones simply never sweep. Read it back before the operator moves on.
    await assertImplementationsBlessed(client, {
      sipaFactory: sipaFactory as `0x${string}`,
      pool: tuple.pool as `0x${string}`,
      depositSIPAImplementation: tuple.depositSIPAImplementation as `0x${string}`,
      registrationSIPAImplementation: tuple.registrationSIPAImplementation as `0x${string}`,
      nameRegistry: nameRegistry as `0x${string}`,
    });
    console.error(`Blessed on SIPAFactory ${sipaFactory} for pool ${tuple.pool}.`);

    await allowlistRecordedFunder(envState, { l1RpcUrl, chainId, nameRegistry, fpcFunder: tuple.fpcFunder });

    if (!broadcasts.length) {
      console.error(`Nothing to broadcast; re-run explorer verification with --verify.`);
    } else if (etherscanKey && chainId !== '31337') {
      verifyContracts(
        forgeEnv,
        chainId,
        { ...tuple, ...tuple.verifiers, withdrawalSubsidyManager },
        tuple.verifiers.libraries ?? [],
      );
    } else {
      console.error('No Etherscan key or local dev chain — skipping source verification.');
    }
  } finally {
    ks.cleanup();
  }
}

/** The addresses an earlier `01-l1` run recorded for this version; the manager is absent while its broadcast is not. */
interface RecordedTuple {
  portal: string;
  pool: string;
  depositSubsidyManager: string;
  withdrawalSubsidyManager?: string;
  operationExecutor: string;
  firstProverProofSubmitter: string;
  fpcFunder: string;
  depositSIPAImplementation: string;
  registrationSIPAImplementation: string;
  verifiers: RefundVerifiers;
}

/**
 * The recorded tuple, or undefined while no portal is recorded. A recorded portal with any other address missing is
 * a partial record the code cannot complete on its own; the operator redeploys with `--force`.
 */
async function readRecordedTuple(state: VersionState): Promise<RecordedTuple | undefined> {
  const [
    portal,
    pool,
    depositSubsidyManager,
    withdrawalSubsidyManager,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    verifiers,
  ] = await Promise.all([
    state.getPortal(),
    state.getPool(),
    state.getDepositSubsidyManager(),
    state.getWithdrawalSubsidyManager(),
    state.getOperationExecutor(),
    state.getFirstProverProofSubmitter(),
    state.getFpcFunder(),
    state.getDepositSIPAImplementation(),
    state.getRegistrationSIPAImplementation(),
    state.getVerifiers(),
  ]);
  if (!portal) {
    return undefined;
  }
  const required = {
    pool,
    depositSubsidyManager,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    verifiers,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => value === undefined)
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(
      `'${state.version}' records portal ${portal} but no ${missing.join(', ')}. The record is partial; ` +
        'check the chain for what landed, then re-run with --force to redeploy the tuple.',
    );
  }
  return {
    portal,
    withdrawalSubsidyManager,
    pool: pool!,
    depositSubsidyManager: depositSubsidyManager!,
    operationExecutor: operationExecutor!,
    firstProverProofSubmitter: firstProverProofSubmitter!,
    fpcFunder: fpcFunder!,
    depositSIPAImplementation: depositSIPAImplementation!,
    registrationSIPAImplementation: registrationSIPAImplementation!,
    verifiers: verifiers!,
  };
}

/** Every recorded address holds code on the chain the run broadcasts to; a record the chain denies stops the run. */
async function assertRecordedCode(client: PublicClient, version: string, recorded: RecordedTuple): Promise<void> {
  const { verifiers, ...addresses } = recorded;
  const entries = Object.entries({ ...addresses, ...verifiers, libraries: undefined }).filter(
    (e): e is [string, string] => typeof e[1] === 'string',
  );
  for (const [name, address] of entries) {
    const code = await client.getCode({ address: address as Address });
    if (!code || code === '0x') {
      throw new Error(
        `'${version}' records ${name}=${address}, which has no code on this chain. The record and the chain ` +
          'disagree; check the RPC and the record before any broadcast, then re-run with --force to redeploy.',
      );
    }
  }
  console.error(`Recorded L1 tuple for '${version}' holds code at every address (${entries.length} checked).`);
}

/** The ClaimFPC beneficiary a new portal skims to, refused while it binds retired constants. */
async function freshFpcBeneficiary(
  client: PublicClient,
  state: VersionState,
  deploymentEnv: string,
  nameRegistry: string,
): Promise<{ address: string; salt: string; eligibility: Awaited<ReturnType<typeof readClaimFpcEligibility>> }> {
  const [claimFpc, fpcBurns] = await Promise.all([state.claimFpcInputs(), state.getFpcBeneficiaryBurns()]);
  const address = await deriveClaimFpcAddress(claimFpc);
  const eligibility = await readClaimFpcEligibility(client, nameRegistry as Address);
  assertFpcBeneficiaryFresh(address, fpcBurns, { deploymentEnv, eligibility });
  return { address, salt: claimFpc.salt, eligibility };
}

async function allowlistRecordedFunder(
  envState: DeploymentEnvState,
  a: { l1RpcUrl: string; chainId: string; nameRegistry: string; fpcFunder: string },
): Promise<void> {
  const chain = withL1PriorityFee(createEthereumChain([a.l1RpcUrl], Number(a.chainId)).chainInfo);
  const outcome = await allowlistFunder({
    publicClient: createPublicClient({ transport: http(a.l1RpcUrl) }),
    nameRegistry: a.nameRegistry as Address,
    fpcFunder: a.fpcFunder as Address,
    hotDomainOwner: async () => {
      const account = privateKeyToAccount((await envState.domainOwnerKey()) as Hex);
      return {
        address: account.address,
        walletClient: createWalletClient({ account, chain, transport: http(a.l1RpcUrl) }),
      };
    },
    log: line => console.error(line),
  });
  if (outcome === 'failed') {
    throw new Error(`the FPC funder ${a.fpcFunder} could not be allowlisted; see the message above.`);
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

function readManifest(manifestRel: string): DeployManifest {
  const manifestPath = path.join(L1_DIR, manifestRel);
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
    'depositSIPAImplementation',
    'registrationSIPAImplementation',
  ] as const) {
    if (!parsed[field] || !/^0x[0-9a-fA-F]{40}$/.test(parsed[field]!)) {
      throw new Error(`deploy manifest ${manifestPath} missing/invalid '${field}': ${parsed[field]}`);
    }
  }
  return parsed as DeployManifest;
}

/** The libraries forge linked during the DeployOxide broadcast, from its run record; empty when the record is absent. */
function readBroadcastLibraries(broadcastRel: string, chainId: string): string[] {
  const recordPath = path.join(L1_DIR, broadcastRel, BROADCAST_RECORD_REL, chainId, 'run-latest.json');
  if (!existsSync(recordPath)) {
    return [];
  }
  try {
    return linkedLibraries(JSON.parse(readFileSync(recordPath, 'utf8')));
  } catch (err: unknown) {
    console.error(`  WARNING: could not read ${recordPath}: ${(err as Error).message}`);
    return [];
  }
}

/** Read the withdrawal subsidy manager address DeployWithdrawalSubsidyManager.s.sol wrote. */
function readWithdrawalSubsidyManager(manifestRel: string): string {
  const manifestPath = path.join(L1_DIR, manifestRel);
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
async function verifyRecorded(
  state: VersionState,
  version: string,
  out: ReturnType<typeof forgeOutputs>,
): Promise<void> {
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
    depositSIPAImplementation,
    registrationSIPAImplementation,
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
    state.getDepositSIPAImplementation(),
    state.getRegistrationSIPAImplementation(),
    state.getVerifiers(),
  ]);
  if (!portal) {
    throw new Error(`no portal recorded for '${version}' — deploy first.`);
  }

  // Chain state, not the explorer: re-checkable on any chain, including the local dev one the explorer skips.
  await verifyRecordedBlessing(state, l1RpcUrl, { pool, depositSIPAImplementation, registrationSIPAImplementation });

  if (chainId === '31337') {
    console.error('Local dev chain — nothing to verify.');
    return;
  }
  if (!etherscanKey) {
    throw new Error('no Etherscan API key (secret oxide/<deployment-env>/etherscan-api-key).');
  }
  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const recordedLibraries = verifiers?.libraries ?? [];
  const broadcastLibraries = recordedLibraries.length ? [] : readBroadcastLibraries(out.broadcastRel, chainId);
  const libraries = recordedLibraries.length ? recordedLibraries : broadcastLibraries;
  console.error(
    recordedLibraries.length
      ? `Linked libraries: ${recordedLibraries.length} from version SSM (verifiers.libraries).`
      : broadcastLibraries.length
        ? `Linked libraries: ${broadcastLibraries.length} from ${path.join(L1_DIR, BROADCAST_RECORD_REL, chainId, 'run-latest.json')} (this machine's last DeployOxide broadcast on chain ${chainId}).`
        : 'Linked libraries: none recorded in version SSM and no broadcast record on this machine; the refund verifiers are skipped.',
  );
  verifyContracts(
    forgeEnv,
    chainId,
    {
      portal,
      pool,
      depositSubsidyManager,
      withdrawalSubsidyManager,
      operationExecutor,
      firstProverProofSubmitter,
      fpcFunder,
      depositSIPAImplementation,
      registrationSIPAImplementation,
      frozenNotes: verifiers?.frozenNotes,
      frozenDeposit: verifiers?.frozenDeposit,
      unprocessedDeposit: verifiers?.unprocessedDeposit,
    },
    libraries,
  );
}

/**
 * Re-run the blessed-set check against the recorded addresses. Skipped, with a note, on a version deployed before
 * the implementations were recorded per pool — there is nothing to check, and the operator should redeploy rather
 * than see a spurious failure.
 */
async function verifyRecordedBlessing(
  state: VersionState,
  l1RpcUrl: string,
  recorded: { pool?: string; depositSIPAImplementation?: string; registrationSIPAImplementation?: string },
): Promise<void> {
  if (!recorded.depositSIPAImplementation || !recorded.registrationSIPAImplementation || !recorded.pool) {
    console.error(
      '  NOTE: no SIPA implementations recorded for this version — it predates the pool-scoped implementations; ' +
        're-deploy to record and bless them.',
    );
    return;
  }
  const [sipaFactory, nameRegistry] = await Promise.all([state.sipaFactory(), state.nameRegistry()]);
  await assertImplementationsBlessed(createPublicClient({ transport: http(l1RpcUrl) }), {
    sipaFactory: sipaFactory as `0x${string}`,
    pool: recorded.pool as `0x${string}`,
    depositSIPAImplementation: recorded.depositSIPAImplementation as `0x${string}`,
    registrationSIPAImplementation: recorded.registrationSIPAImplementation as `0x${string}`,
    nameRegistry: nameRegistry as `0x${string}`,
  });
  console.error(`Blessed on SIPAFactory ${sipaFactory} for pool ${recorded.pool}.`);
}

/** Best-effort explorer verification — non-fatal; re-run with --verify to retry. */
function verifyContracts(
  forgeEnv: NodeJS.ProcessEnv,
  chainId: string,
  manifest: VerifyManifest,
  libraries: readonly string[],
): void {
  console.error('== Verify (best-effort; re-run with --verify to retry) ==');
  for (const target of verifyTargets(chainId, manifest, libraries)) {
    if (target.skip) {
      console.error(`  NOTE: ${target.field} @ ${target.address} skipped: ${target.skip}`);
      continue;
    }
    try {
      execFileSync(
        FORGE,
        [
          'verify-contract',
          target.address,
          target.contract,
          '--chain',
          chainId,
          '--rpc-url',
          'l1',
          ...target.flags,
          '--watch',
        ],
        { cwd: L1_DIR, env: forgeEnv, stdio: 'inherit' },
      );
    } catch {
      console.error(`  WARNING: verification of ${target.contract} @ ${target.address} did not complete.`);
    }
  }
}

runAsScript(import.meta.url, run);
