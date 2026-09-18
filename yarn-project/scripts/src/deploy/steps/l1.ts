import { createEthereumChain } from '@aztec/ethereum/chain';
import { RegistryAbi } from '@aztec/l1-artifacts';

import { parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { withL1PriorityFee } from '@oxide/deploy-lib/l1_fees.js';
import { VersionState } from '@oxide/deploy-lib/state.js';

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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
import { validateAztecDeployment } from '../resolve_aztec_deployment.js';
import { pricingFromEnv, readPricingConfigEnv } from './config.js';
import { liveAztecDiscovery } from './deps.js';
import {
  TUPLE_DEFAULTS,
  TUPLE_NODES,
  type TupleAddresses,
  type TupleInputs,
  applyTuple,
  predictTuple,
  readBindings,
  verifierLibraries,
} from './l1_tuple.js';
import {
  type RecordedTuple,
  type VerifyManifest,
  assertImplementationsBlessed,
  assertTupleBindings,
  readRecordedTuple,
  verifyTargets,
} from './l1_verify.js';

/**
 * The `01-l1` step — one version's L1 tuple. Deploy its refund verifiers + OxidePortal in forge
 * (DeployOxide.s.sol), then record their addresses in version SSM.
 *
 * The step resolves its inputs (shared L1 handles, the version's seed inputs and secrets, all from `VersionState`),
 * discovers the Aztec deployment, guards the chain and the funding, and applies the tuple through `l1_tuple.ts`:
 * every contract at its CREATE2 address through the deterministic deployer, every binding after a read. The
 * addresses follow from the inputs, so a rerun needs no record to complete an interrupted apply, and a version
 * whose record predates deterministic addresses keeps its contracts as inputs. The record is written after the
 * apply for the later steps and the manifest. `--force` changes nothing here; a changed tuple is a new version label.
 * `--verify` re-runs explorer verification alone from the recorded addresses.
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
export async function run(opts?: StepOpts): Promise<void> {
  const argv = opts?.argv ?? process.argv;
  const deploymentEnv = opts?.deploymentEnv ?? parseDeploymentEnvFlag(argv);
  const version = opts?.version ?? parseStringFlag(argv, 'version');
  const plan = opts?.plan ?? argv.includes('--plan');
  const autoYes = argv.includes('--yes');
  const aztec = opts?.deps?.aztec ?? liveAztecDiscovery;
  const envState = opts?.deps?.envState ?? DeploymentEnvState.forDeploymentEnv(deploymentEnv);

  if (!version) {
    throw new Error(
      `--deployment-env ${deploymentEnv} requires --version <v> (per-version SSM scope, e.g. --version v4).`,
    );
  }
  const profile = profileFor(deploymentEnv);
  const state = opts?.deps?.versionState ?? VersionState.forDeploymentEnv(deploymentEnv, version);

  if (argv.includes('--verify')) {
    ensureBuilt();
    await verifyRecorded(state, version);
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

  // A record is completed, never replaced: its addresses are inputs, and only what it lacks is deployed. Every
  // recorded address must hold code and be bound, or the run stops here. A version deployed before deterministic
  // addresses keeps its contracts; a changed input means a new version label, not a redeploy under this one.
  const recorded = await readRecordedTuple(state);
  if (recorded) {
    await assertRecordedCode(client, version, recorded);
    await assertTupleBindings(client, recorded);
  }

  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} priceFeed=${priceFeed} sipaFactory=${sipaFactory} ` +
      `rollupVer=${aztecDeployment.rollupVersion}` +
      `${pin ? ' (pinned)' : ''}` +
      (recorded ? ` recorded portal=${recorded.portal}` : ''),
  );

  // The tuple's inputs, checked above; the addresses follow from them. A recorded version keeps its contracts as
  // inputs, so only what it lacks is predicted and deployed.
  const rollup = (await client.readContract({
    address: aztecDeployment.registry as Address,
    abi: RegistryAbi,
    functionName: 'getRollup',
    args: [BigInt(aztecDeployment.rollupVersion)],
  } as never)) as Address;
  const deployer = privateKeyToAccount((await state.deployerKey()) as Hex);
  const beneficiary = recorded ? undefined : await freshFpcBeneficiary(client, state, deploymentEnv, nameRegistry);
  const recordedBeneficiary = recorded ? await state.getFpcBeneficiary() : undefined;
  const inputs: TupleInputs = {
    deploymentEnv,
    version,
    chainId,
    owner: (process.env.OXIDE_OWNER as Address | undefined) ?? deployer.address,
    postDeployOwner: process.env.OXIDE_POST_DEPLOY_OWNER as Address | undefined,
    token: token as Address,
    certManager: certManager as Address,
    nitroValidator: nitroValidator as Address,
    priceFeed: priceFeed as Address,
    registry: aztecDeployment.registry as Address,
    rollup,
    rollupVersion: BigInt(aztecDeployment.rollupVersion),
    nameRegistry: nameRegistry as Address,
    sipaFactory: sipaFactory as Address,
    fpcBeneficiary: (beneficiary?.address ?? recordedBeneficiary ?? `0x${'0'.repeat(64)}`) as Hex,
    fpcFundingCut: BigInt(profile.fpcFundingCut),
    rate: envBigint('OXIDE_RATE', TUPLE_DEFAULTS.rate),
    globalLimit: envBigint('OXIDE_GLOBAL_LIMIT', TUPLE_DEFAULTS.globalLimit),
    depositConfig: {
      approximateMinProfit: envBigint('OXIDE_DEPOSIT_MIN_PROFIT', TUPLE_DEFAULTS.depositConfig.approximateMinProfit),
      max: envBigint('OXIDE_DEPOSIT_MAX', TUPLE_DEFAULTS.depositConfig.max),
      minFee: envBigint('OXIDE_DEPOSIT_MIN_FEE', TUPLE_DEFAULTS.depositConfig.minFee),
    },
    pricing: pricingFromEnv(pricingConfigEnv),
  };
  const existing = recorded ? recordedNodes(recorded) : {};
  const predicted = predictTuple(inputs, existing);
  const status = await Promise.all(
    TUPLE_NODES.filter(n => predicted.addresses[n] !== undefined).map(async n => {
      const code = await client.getCode({ address: predicted.addresses[n] });
      const has = code !== undefined && code !== '0x';
      return { node: n, address: predicted.addresses[n], has, given: predicted.given.includes(n) };
    }),
  );
  const toDeploy = status.filter(s => !s.has && !s.given);
  console.error(
    `Resolved L1 inputs for '${version}': chain=${chainId} token=${token} cert=${certManager} ` +
      `validator=${nitroValidator} priceFeed=${priceFeed} sipaFactory=${sipaFactory} rollup=${rollup} ` +
      `rollupVer=${aztecDeployment.rollupVersion}${pin ? ' (pinned)' : ''} owner=${inputs.owner}`,
  );
  for (const s of status) {
    console.error(
      `  ${s.node.padEnd(32)} ${s.address}  ${s.given ? 'recorded' : s.has ? 'has code, reused' : 'to deploy'}`,
    );
  }
  const bindings = await readBindings(client, inputs, predicted.addresses);
  for (const b of bindings) {
    console.error(`  ${b.name.padEnd(48)} ${b.done ? 'done' : b.blocked ? `BLOCKED: ${b.blocked}` : 'to do'}`);
  }
  const pendingBindings = bindings.filter(b => !b.done);
  if (plan) {
    console.error(
      `--plan: would deploy ${toDeploy.length} contract(s) and run ${pendingBindings.length} binding(s). ` +
        'No txs, no SSM writes.',
    );
    return;
  }

  const chain = withL1PriorityFee(createEthereumChain([l1RpcUrl], Number(chainId)).chainInfo);
  const walletClient = createWalletClient({ account: deployer, chain, transport: http(l1RpcUrl) });
  if (toDeploy.length > 0 || pendingBindings.length > 0) {
    const balance = await client.getBalance({ address: deployer.address });
    if (balance === 0n) {
      throw new Error(
        `deployer ${deployer.address} has zero balance on chain ${chainId}. Fund it (faucet for testnets).`,
      );
    }
    console.error(
      `Ready to deploy ${toDeploy.map(s => s.node).join(', ') || 'nothing'} and bind ` +
        `${pendingBindings.map(b => b.name).join(', ') || 'nothing'} for '${version}' as ${deployer.address} ` +
        `(balance ${balance} wei); subsidy managers end up owned by ${inputs.postDeployOwner ?? `${inputs.owner} (OXIDE_POST_DEPLOY_OWNER unset)`}`,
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

  const applied = await applyTuple({ publicClient: client, walletClient, account: deployer.address }, inputs, existing);
  const a = applied.predicted.addresses;
  // Equal code and inputs name the same deployment; the bindings are read back so the tuple is also a bound one.
  await assertTupleBindings(client, { ...a, verifiers: a });
  const libraries = recorded?.verifiers.libraries?.length ? recorded.verifiers.libraries : verifierLibraries(a);

  // The record follows the apply. A rerun needs no record to complete the tuple: the addresses follow from the
  // inputs and the chain says which hold code. The record serves the later steps and the manifest.
  await state.setPortal(a.portal);
  await state.setDepositSubsidyManager(a.depositSubsidyManager);
  await state.setWithdrawalSubsidy(a.withdrawalSubsidy);
  await state.setProverSubsidy(a.proverSubsidy);
  await state.setPlainWithdrawalExecutor(a.plainWithdrawalExecutor);
  await state.setOperationExecutor(a.operationExecutor);
  await state.setFirstProverProofSubmitter(a.firstProverProofSubmitter);
  await state.setDepositSIPAImplementation(a.depositSIPAImplementation);
  await state.setRegistrationSIPAImplementation(a.registrationSIPAImplementation);
  await state.setFpcFunder(a.fpcFunder);
  await state.setVerifiers({
    frozenNotes: a.frozenNotes,
    frozenDeposit: a.frozenDeposit,
    unprocessedDeposit: a.unprocessedDeposit,
    libraries,
  });
  if (beneficiary) {
    await state.writeFpcBeneficiary(beneficiary.address, beneficiary.salt);
    await state.recordFpcBeneficiaryBurn({
      beneficiary: beneficiary.address,
      salt: beneficiary.salt,
      portal: a.portal,
      fpcFunder: a.fpcFunder,
      version,
      nameRegistry: beneficiary.eligibility.nameRegistry,
      domainOwner: beneficiary.eligibility.domainOwner,
    });
  }
  if (!recorded) {
    // Cache the resolved Aztec deployment the portal was bound to, so later steps read the rollup version
    // from here rather than re-resolving and risking mid-deploy drift.
    await state.setAztecDeployment(aztecDeployment);
    // Pin the proven L2 checkpoint at deploy time so a watcher on a fresh state database can start here.
    // Skip while nothing is proven.
    const provenCheckpoint = await aztec.provenCheckpoint(aztecNodeUrl, aztecNodeApiKey);
    if (provenCheckpoint >= 1) {
      await state.setDeploymentStartCheckpoint(provenCheckpoint);
    }
  }

  console.error(
    `\nL1 tuple for '${version}': ${applied.deployed.length} deployed, ${applied.bound.length} bound; ` +
      `portal=${a.portal} depositSubsidyManager=${a.depositSubsidyManager} ` +
      `withdrawalSubsidy=${a.withdrawalSubsidy} proverSubsidy=${a.proverSubsidy} ` +
      `plainWithdrawalExecutor=${a.plainWithdrawalExecutor} frozenNotes=${a.frozenNotes} ` +
      `frozenDeposit=${a.frozenDeposit} unprocessedDeposit=${a.unprocessedDeposit} ` +
      `operationExecutor=${a.operationExecutor} fpcFunder=${a.fpcFunder} ` +
      `depositSIPAImplementation=${a.depositSIPAImplementation} ` +
      `registrationSIPAImplementation=${a.registrationSIPAImplementation}`,
  );

  // The blessing is the half of the deploy no address can show: an unblessed implementation still clones, and the
  // clones simply never sweep. Read it back before the operator moves on.
  await assertImplementationsBlessed(client, {
    sipaFactory: sipaFactory as Address,
    portal: a.portal,
    depositSIPAImplementation: a.depositSIPAImplementation,
    registrationSIPAImplementation: a.registrationSIPAImplementation,
    nameRegistry: nameRegistry as Address,
  });
  console.error(`Blessed on SIPAFactory ${sipaFactory} for Portal ${a.portal}.`);

  await allowlistRecordedFunder(envState, { l1RpcUrl, chainId, nameRegistry, fpcFunder: a.fpcFunder });

  if (applied.deployed.length === 0) {
    console.error('Nothing deployed; re-run explorer verification with --verify.');
  } else if (etherscanKey && chainId !== '31337') {
    ensureBuilt();
    verifyContracts(
      { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey },
      chainId,
      { ...a, verifiers: undefined } as VerifyManifest,
      libraries,
    );
  } else {
    console.error('No Etherscan key or local dev chain — skipping source verification.');
  }
}

/** The recorded tuple as tuple nodes; the libraries are not recorded as addresses and are not needed for given verifiers. */
function recordedNodes(r: RecordedTuple): Partial<TupleAddresses> {
  return {
    portal: r.portal as Address,
    depositSubsidyManager: r.depositSubsidyManager as Address,
    ...(r.withdrawalSubsidy ? { withdrawalSubsidy: r.withdrawalSubsidy as Address } : {}),
    ...(r.proverSubsidy ? { proverSubsidy: r.proverSubsidy as Address } : {}),
    plainWithdrawalExecutor: r.plainWithdrawalExecutor as Address,
    operationExecutor: r.operationExecutor as Address,
    firstProverProofSubmitter: r.firstProverProofSubmitter as Address,
    fpcFunder: r.fpcFunder as Address,
    depositSIPAImplementation: r.depositSIPAImplementation as Address,
    registrationSIPAImplementation: r.registrationSIPAImplementation as Address,
    frozenNotes: r.verifiers.frozenNotes as Address,
    frozenDeposit: r.verifiers.frozenDeposit as Address,
    unprocessedDeposit: r.verifiers.unprocessedDeposit as Address,
  };
}

function envBigint(name: string, fallback: bigint): bigint {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : BigInt(raw);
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
          'disagree; check the RPC and the record before any broadcast. A changed tuple is a new version label.',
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
    plainWithdrawalExecutor,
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
    state.getPlainWithdrawalExecutor(),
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
  await verifyRecordedBlessing(state, l1RpcUrl, { portal, depositSIPAImplementation, registrationSIPAImplementation });

  if (chainId === '31337') {
    console.error('Local dev chain — nothing to verify.');
    return;
  }
  if (!etherscanKey) {
    throw new Error('no Etherscan API key (secret oxide/<deployment-env>/etherscan-api-key).');
  }
  const forgeEnv: NodeJS.ProcessEnv = { ...process.env, L1_RPC_URL: l1RpcUrl, ETHERSCAN_API_KEY: etherscanKey };
  const libraries = verifiers?.libraries ?? [];
  console.error(
    libraries.length
      ? `Linked libraries: ${libraries.length} from version SSM (verifiers.libraries).`
      : 'Linked libraries: none recorded in version SSM; the refund verifiers are skipped.',
  );
  verifyContracts(
    forgeEnv,
    chainId,
    {
      portal,
      depositSubsidyManager,
      withdrawalSubsidy,
      proverSubsidy,
      plainWithdrawalExecutor,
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
