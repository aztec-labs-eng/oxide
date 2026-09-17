import { createEthereumChain } from '@aztec/ethereum/chain';

import { type DeploymentEnv, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { l1PriorityFeeWei, withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { VersionState } from '@oxide/deploy-lib/state.js';
import { createNodeClient } from '@oxide/oxide-lib/aztec_node_client.js';

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { type Address, type Hex, createPublicClient, createWalletClient, http } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { runAsScript } from '../../lib/entrypoint.js';
import type { StepOpts } from '../cli_args.js';
import { FORGE } from '../foundry.js';
import { assertFpcBeneficiaryFresh, deriveClaimFpcAddress, readClaimFpcEligibility } from '../fpc_beneficiary.js';
import { allowlistFunder } from '../fpc_funder_allowlist.js';
import { chainGuard } from '../guards.js';
import { importDeployerKeystore } from '../keystore.js';
import { resolveAztecDeployment } from '../resolve_aztec_deployment.js';
import { readPricingConfigEnv } from './config.js';
import { type VerifyManifest, assertImplementationsBlessed, linkedLibraries, verifyTargets } from './l1_verify.js';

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
const TESTNET_PRICING = path.join(REPO_ROOT, 'deploy', 'pricing', 'testnet.json');
const FORGE_SCRIPT = 'script/DeployOxide.s.sol:DeployOxide';
/** Where DeployOxide.s.sol writes its address manifest (relative to L1_DIR). */
const SUBSIDIES_SCRIPT = 'script/DeploySubsidies.s.sol:DeploySubsidies';
const MANIFEST_REL = 'out/oxide-deploy-manifest.json';
/** Where forge records the DeployOxide broadcast, including the libraries it linked (relative to L1_DIR). */
const BROADCAST_RECORD_REL = 'broadcast/DeployOxide.s.sol';
/** Where DeploySubsidies.s.sol writes its address manifest (relative to L1_DIR). */
const SUBSIDIES_MANIFEST_REL = 'out/oxide-subsidies-manifest.json';

interface DeployManifest {
  portal: string;
  /** The DepositSubsidyManager DeployOxide deploys alongside the portal. */
  depositSubsidyManager: string;
  frozenNotes: string;
  frozenDeposit: string;
  unprocessedDeposit: string;
  /** The permissionless executor relayers submit broadcast L1 operations through. */
  operationExecutor: string;
  /** The executor that finalizes plain withdrawals on behalf of the portal. */
  plainWithdrawalExecutor: string;
  /** The submitter prover nodes target so a proof captures first-prover status in the Portal. */
  firstProverProofSubmitter: string;
  /** The FPCFunder the portal skims its FPC funding cut to. */
  fpcFunder: string;
  /** This version's deposit-intent SIPA implementation, blessed on the env-level factory by the same broadcast. */
  depositSIPAImplementation: string;
  /** This version's registration-intent SIPA implementation, blessed alongside it. */
  registrationSIPAImplementation: string;
}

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
  const state = VersionState.forDeploymentEnv(deploymentEnv, version);

  if (process.argv.includes('--verify')) {
    ensureBuilt();
    await verifyRecorded(state, version);
    return;
  }

  if (profile.l1Token === 'seeded' && !parseStringFlag(process.argv, 'pricing-config')) {
    throw new Error(
      `01-l1: --pricing-config is required on '${deploymentEnv}' — subsidy pricing is a governance choice.`,
    );
  }
  const pricingConfigEnv = readPricingConfigEnv(
    process.argv,
    profile.l1Token === 'deploy-test' ? TESTNET_PRICING : undefined,
  );

  if (!force && !plan && (await state.hasPortal())) {
    console.log(`Portal for '${version}' already deployed: ${await state.getPortal()}`);
    console.log('Re-deploy with --force, or re-run explorer verification with --verify.');
    try {
      const [fpcFunder, l1RpcUrl, nameRegistry] = await Promise.all([
        state.getFpcFunder(),
        state.l1RpcUrl(),
        state.nameRegistry(),
      ]);
      if (!fpcFunder) {
        console.error(`No fpc-funder recorded for '${version}'; nothing to allowlist.`);
        return;
      }
      const chainId = await chainGuard(state, l1RpcUrl);
      await allowlistRecordedFunder(deploymentEnv, { l1RpcUrl, chainId, nameRegistry, fpcFunder });
    } catch (err: unknown) {
      console.error(`WARNING: could not check the FPC funder allowlist: ${(err as Error).message}`);
    }
    return;
  }

  ensureBuilt();

  // Resolve every input from version + shared SSM and Secrets Manager.
  const [
    token,
    certManager,
    nitroValidator,
    priceFeed,
    nameRegistry,
    sipaFactory,
    chainId,
    aztecNodeUrl,
    aztecNodeApiKey,
    pin,
    l1RpcUrl,
    etherscanKey,
    claimFpc,
    fpcBurns,
  ] = await Promise.all([
    state.token(),
    state.certManager(),
    state.nitroValidator(),
    state.priceFeed(),
    state.nameRegistry(),
    state.sipaFactory(),
    state.chainId(),
    state.aztecNodeUrl(),
    state.aztecNodeApiKey(),
    state.rollupVersionPin(),
    state.l1RpcUrl(),
    state.etherscanApiKey(),
    state.claimFpcInputs(),
    state.getFpcBeneficiaryBurns(),
  ]);

  // Discover the Aztec deployment from the version's node (enforces the rollup-version pin if set).
  const aztecDeployment = await resolveAztecDeployment(aztecNodeUrl, pin || undefined, aztecNodeApiKey);

  // Chain-id guard against the L1 RPC we'll broadcast to.
  await chainGuard(state, l1RpcUrl);
  const client = createPublicClient({ transport: http(l1RpcUrl) });

  // Immutable all the way down (portal -> funder -> beneficiary), so this is the last point a
  // beneficiary whose ClaimFPC binds retired constants can be caught.
  const fpcBeneficiary = await deriveClaimFpcAddress(claimFpc);
  const fpcSalt = claimFpc.salt;
  const eligibility = await readClaimFpcEligibility(client, nameRegistry as Address);
  assertFpcBeneficiaryFresh(fpcBeneficiary, fpcBurns, { deploymentEnv, eligibility });

  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} priceFeed=${priceFeed} sipaFactory=${sipaFactory} ` +
      `rollupVer=${aztecDeployment.rollupVersion}` +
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
    OXIDE_NAME_REGISTRY: nameRegistry,
    // The environment's permanent factory. The script deploys this version's intent implementations against the
    // Portal it just created, then blesses them on this factory — which is owner-gated, and the owner is this same
    // deployer key.
    OXIDE_SIPA_FACTORY: sipaFactory,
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
    execFileSync(FORGE, ['script', FORGE_SCRIPT, '--rpc-url', 'l1', '--sender', forgeEnv.OXIDE_OWNER], {
      cwd: L1_DIR,
      env: forgeEnv,
      stdio: 'inherit',
    });
    console.error(
      '--plan: would broadcast DeployOxide then DeploySubsidies, ' +
        'and record portal + subsidy managers + verifiers + aztec deployment. No txs, no SSM writes.',
    );
    return;
  }

  // Ephemeral deployer keystore + funding guard.
  const ks = importDeployerKeystore(await state.deployerKey());
  try {
    forgeEnv.OXIDE_OWNER = process.env.OXIDE_OWNER ?? ks.address;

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
    // forge sizes its max fee from the RPC's tip estimate, which can be 0 on a quiet mainnet; hand it both so the
    // priority floor never exceeds the max fee.
    const priorityFee = await l1PriorityFeeWei(client);
    const maxFee = (await client.getBlock()).baseFeePerGas! * 2n + priorityFee;
    const broadcastArgs = (script: string, env: NodeJS.ProcessEnv) =>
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

    console.error('== Broadcast: portal ==');
    broadcastArgs(FORGE_SCRIPT, forgeEnv);
    const manifest = readManifest();
    const libraries = readBroadcastLibraries(chainId);

    console.error('== Broadcast: withdrawal + prover subsidies ==');
    broadcastArgs(SUBSIDIES_SCRIPT, {
      ...forgeEnv,
      ...pricingConfigEnv,
      OXIDE_PORTAL: manifest.portal,
      OXIDE_PLAIN_WITHDRAWAL_EXECUTOR: manifest.plainWithdrawalExecutor,
      OXIDE_SUBSIDIES_MANIFEST_PATH: SUBSIDIES_MANIFEST_REL,
    });
    const { withdrawalSubsidy, proverSubsidy } = readSubsidies();

    await state.setPortal(manifest.portal);
    await state.setDepositSubsidyManager(manifest.depositSubsidyManager);
    await state.setWithdrawalSubsidy(withdrawalSubsidy);
    await state.setProverSubsidy(proverSubsidy);
    await state.setOperationExecutor(manifest.operationExecutor);
    await state.setPlainWithdrawalExecutor(manifest.plainWithdrawalExecutor);
    await state.setFirstProverProofSubmitter(manifest.firstProverProofSubmitter);
    await state.setDepositSIPAImplementation(manifest.depositSIPAImplementation);
    await state.setRegistrationSIPAImplementation(manifest.registrationSIPAImplementation);
    await state.setFpcFunder(manifest.fpcFunder);
    await state.writeFpcBeneficiary(fpcBeneficiary, fpcSalt);
    await state.recordFpcBeneficiaryBurn({
      beneficiary: fpcBeneficiary,
      salt: fpcSalt,
      portal: manifest.portal,
      fpcFunder: manifest.fpcFunder,
      version,
      nameRegistry: eligibility.nameRegistry,
      domainOwner: eligibility.domainOwner,
    });
    await state.setVerifiers({
      frozenNotes: manifest.frozenNotes,
      frozenDeposit: manifest.frozenDeposit,
      unprocessedDeposit: manifest.unprocessedDeposit,
      libraries,
    });
    // Cache the resolved Aztec deployment the portal was bound to, so later steps read the rollup version
    // from here rather than re-resolving and risking mid-deploy drift.
    await state.setAztecDeployment(aztecDeployment);

    // Pin the proven L2 checkpoint at deploy time so a watcher on a fresh state database can start here.
    // Skip while nothing is proven.
    const provenCheckpoint = Number(
      await createNodeClient({ url: aztecNodeUrl, apiKey: aztecNodeApiKey }).getCheckpointNumber('proven'),
    );
    if (provenCheckpoint >= 1) {
      await state.setDeploymentStartCheckpoint(provenCheckpoint);
    }

    console.error(
      `\nL1 tuple deployed for '${version}': portal=${manifest.portal} ` +
        `depositSubsidyManager=${manifest.depositSubsidyManager} ` +
        `withdrawalSubsidy=${withdrawalSubsidy} proverSubsidy=${proverSubsidy} ` +
        `frozenNotes=${manifest.frozenNotes} ` +
        `frozenDeposit=${manifest.frozenDeposit} unprocessedDeposit=${manifest.unprocessedDeposit} ` +
        `operationExecutor=${manifest.operationExecutor} ` +
        `plainWithdrawalExecutor=${manifest.plainWithdrawalExecutor} ` +
        `depositSIPAImplementation=${manifest.depositSIPAImplementation} ` +
        `registrationSIPAImplementation=${manifest.registrationSIPAImplementation}`,
    );

    // The blessing is the half of the broadcast no address can show: an unblessed implementation still clones, and
    // the clones simply never sweep. Read it back before the operator moves on.
    await assertImplementationsBlessed(client, {
      sipaFactory: sipaFactory as `0x${string}`,
      portal: manifest.portal as `0x${string}`,
      depositSIPAImplementation: manifest.depositSIPAImplementation as `0x${string}`,
      registrationSIPAImplementation: manifest.registrationSIPAImplementation as `0x${string}`,
      nameRegistry: nameRegistry as `0x${string}`,
    });
    console.error(`Blessed on SIPAFactory ${sipaFactory} for Portal ${manifest.portal}.`);

    await allowlistRecordedFunder(deploymentEnv, { l1RpcUrl, chainId, nameRegistry, fpcFunder: manifest.fpcFunder });

    if (etherscanKey && chainId !== '31337') {
      verifyContracts(forgeEnv, chainId, { ...manifest, withdrawalSubsidy, proverSubsidy }, libraries);
    } else {
      console.error('No Etherscan key or local dev chain — skipping source verification.');
    }
  } finally {
    ks.cleanup();
  }
}

async function allowlistRecordedFunder(
  deploymentEnv: DeploymentEnv,
  a: { l1RpcUrl: string; chainId: string; nameRegistry: string; fpcFunder: string },
): Promise<void> {
  const chain = withL1PriorityFee(createEthereumChain([a.l1RpcUrl], Number(a.chainId)).chainInfo);
  await allowlistFunder({
    publicClient: createPublicClient({ transport: http(a.l1RpcUrl) }),
    nameRegistry: a.nameRegistry as Address,
    fpcFunder: a.fpcFunder as Address,
    hotDomainOwner: async () => {
      const account = privateKeyToAccount(
        (await DeploymentEnvState.forDeploymentEnv(deploymentEnv).domainOwnerKey()) as Hex,
      );
      return {
        address: account.address,
        walletClient: createWalletClient({ account, chain, transport: http(a.l1RpcUrl) }),
      };
    },
    log: line => console.error(line),
  });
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
    'depositSubsidyManager',
    'frozenNotes',
    'frozenDeposit',
    'unprocessedDeposit',
    'operationExecutor',
    'plainWithdrawalExecutor',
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
function readBroadcastLibraries(chainId: string): string[] {
  const recordPath = path.join(L1_DIR, BROADCAST_RECORD_REL, chainId, 'run-latest.json');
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

/** Read the two subsidy addresses DeploySubsidies.s.sol wrote. */
function readSubsidies(): { withdrawalSubsidy: string; proverSubsidy: string } {
  const manifestPath = path.join(L1_DIR, SUBSIDIES_MANIFEST_REL);
  let parsed: { withdrawalSubsidy?: string; proverSubsidy?: string };
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err: unknown) {
    throw new Error(`could not read subsidies manifest at ${manifestPath}: ${(err as Error).message}`);
  }
  for (const key of ['withdrawalSubsidy', 'proverSubsidy'] as const) {
    const address = parsed[key];
    if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw new Error(`subsidies manifest ${manifestPath} missing/invalid '${key}': ${address}`);
    }
  }
  return { withdrawalSubsidy: parsed.withdrawalSubsidy!, proverSubsidy: parsed.proverSubsidy! };
}

/** Verify-only mode: explorer verification of the version's recorded addresses, no broadcast. */
async function verifyRecorded(state: VersionState, version: string): Promise<void> {
  const [
    chainId,
    l1RpcUrl,
    etherscanKey,
    portal,
    depositSubsidyManager,
    withdrawalSubsidy,
    proverSubsidy,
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
    state.getDepositSubsidyManager(),
    state.getWithdrawalSubsidy(),
    state.getProverSubsidy(),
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
  await verifyRecordedBlessing(state, l1RpcUrl, {
    portal,
    depositSIPAImplementation,
    registrationSIPAImplementation,
  });

  if (chainId === '31337') {
    console.error('Local dev chain — nothing to verify.');
    return;
  }
  if (!etherscanKey) {
    throw new Error('no Etherscan API key (secret oxide/<deployment-env>/etherscan-api-key).');
  }
  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const recordedLibraries = verifiers?.libraries ?? [];
  const broadcastLibraries = recordedLibraries.length ? [] : readBroadcastLibraries(chainId);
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
      depositSubsidyManager,
      withdrawalSubsidy,
      proverSubsidy,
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
 * the implementations were recorded per portal — there is nothing to check, and the operator should redeploy rather
 * than see a spurious failure.
 */
async function verifyRecordedBlessing(
  state: VersionState,
  l1RpcUrl: string,
  recorded: { portal?: string; depositSIPAImplementation?: string; registrationSIPAImplementation?: string },
): Promise<void> {
  if (!recorded.depositSIPAImplementation || !recorded.registrationSIPAImplementation || !recorded.portal) {
    console.error(
      '  NOTE: no SIPA implementations recorded for this version — it predates the portal-scoped implementations; ' +
        're-deploy to record and bless them.',
    );
    return;
  }
  const [sipaFactory, nameRegistry] = await Promise.all([state.sipaFactory(), state.nameRegistry()]);
  await assertImplementationsBlessed(createPublicClient({ transport: http(l1RpcUrl) }), {
    sipaFactory: sipaFactory as `0x${string}`,
    portal: recorded.portal as `0x${string}`,
    depositSIPAImplementation: recorded.depositSIPAImplementation as `0x${string}`,
    registrationSIPAImplementation: recorded.registrationSIPAImplementation as `0x${string}`,
    nameRegistry: nameRegistry as `0x${string}`,
  });
  console.error(`Blessed on SIPAFactory ${sipaFactory} for Portal ${recorded.portal}.`);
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
