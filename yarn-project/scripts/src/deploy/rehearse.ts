import { type DeploymentEnv, parseDeploymentEnvFlag, parseStringFlag } from '@oxide/deploy-lib/deployment_env.js';
import { profileFor } from '@oxide/deploy-lib/deployment_env_profile.js';
import { DeploymentEnvState } from '@oxide/deploy-lib/deployment_env_state.js';
import { RehearsalStore } from '@oxide/deploy-lib/rehearsal_store.js';
import { type AztecDeployment, VersionState } from '@oxide/deploy-lib/state.js';
import {
  DepositSubsidyAbi,
  OxidePortalAbi,
  PlainWithdrawalExecutorAbi,
  ProverSubsidyAbi,
  WithdrawalSubsidyAbi,
  readAccountMetadataRegistry,
  readDomainOwner,
  readRegistrationController,
  readResolver,
} from '@oxide/l1-contracts';

import { type ChildProcess, spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, extname, join } from 'node:path';
import { type Address, type Hex, type PublicClient, createPublicClient, http, parseEther } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { parseDeployArgs, rejectUnknownFlags, requireVersionLabel } from './cli_args.js';
import { runDeploymentEnvStep, runVersionStep } from './dispatch.js';
import { ANVIL } from './foundry.js';
import { chainGuard, requireTools } from './guards.js';
import { PRICING_ENV, pricingFromEnv, readPricingConfigEnv } from './steps/config.js';
import type { AztecDiscovery, StepDeps } from './steps/deps.js';
import { TESTNET_PRICING } from './steps/l1.js';
import { EXECUTOR_FLOW, TUPLE_DEFAULTS, flowPricing } from './steps/l1_tuple.js';
import { assertImplementationsBlessed } from './steps/l1_verify.js';

/**
 * `deploy rehearse`: run the L1 deploy steps against a fork of the deployment env's chain, with the env's state in a
 * file instead of SSM and Secrets Manager. The steps run through the same dispatch, the same functions and the same
 * state classes a live deploy uses; only the clients under the state classes, the Aztec node reads and the L1 RPC
 * differ.
 *
 * What a rehearsal proves: the steps in `REHEARSAL_STEPS` complete on the fork and leave the tuple the postconditions
 * below read back against the resolved inputs. What it does not prove: the L2 steps, the AWS steps, live signing
 * authority (the fixture holds test keys) and the live RPC's mempool policy. A green result is not approval for a
 * deploy.
 *
 *   deploy rehearse --deployment-env staging --version v9 --fixture deploy/rehearsal/staging.json \
 *     --store /tmp/r1/store.json --fork-url https://ethereum-sepolia-rpc.publicnode.com [--fork-block <n>] \
 *     [--to 01-contracts | --only 01-l1] [-- <flags passed to the steps>]
 *
 * `--rpc-url <url>` attaches to a chain that already runs (a fork another process started) instead of starting one.
 * `--store` names the working state file. With `--fixture` the fixture is copied there first and the store must not
 * exist yet; without it the store must exist, which is how a second run continues the first one's state.
 */
export const REHEARSAL_STEPS = ['01-contracts', '01-l1'] as const;
export type RehearsalStep = (typeof REHEARSAL_STEPS)[number];

/**
 * The flags the two rehearsed steps read, each passed only to the step that reads it. Any other step flag is refused
 * before anything runs, as the live version parser refuses it. The preserve and retire modes are not rehearsed: this
 * rehearsal deploys a new env tuple, and its postconditions expect a new generation's pointers.
 */
const ENV_STEP_FLAGS: ReadonlySet<string> = new Set(['--registration-min', '--registration-fee', '--entry-point']);
const VERSION_STEP_FLAGS: ReadonlySet<string> = new Set(['--pricing-config']);
const STEP_FLAGS: ReadonlySet<string> = new Set([...ENV_STEP_FLAGS, ...VERSION_STEP_FLAGS, '--force']);
const OWN_FLAGS: ReadonlySet<string> = new Set([
  '--deployment-env',
  '--version',
  '--fork-url',
  '--rpc-url',
  '--fork-block',
  '--fixture',
  '--store',
  '--only',
  '--to',
]);

/** The flags of `argv` that one step reads, each with its value; `--force` goes to both. */
function flagsFor(argv: readonly string[], known: ReadonlySet<string>): string[] {
  const kept: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i].split('=')[0];
    if (flag === '--force') {
      kept.push(argv[i]);
    } else if (known.has(flag)) {
      kept.push(argv[i]);
      if (!argv[i].includes('=') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        kept.push(argv[++i]);
      }
    }
  }
  return kept;
}

/** Parameters the fixture and the store carry under a prefix no deploy state uses. */
const FIXTURE_KEYS = {
  aztecL1ChainId: '/rehearsal/aztec/l1-chain-id',
  aztecRegistry: '/rehearsal/aztec/registry',
  aztecRollupVersion: '/rehearsal/aztec/rollup-version',
  aztecProvenCheckpoint: '/rehearsal/aztec/proven-checkpoint',
} as const;

/** Forge inputs a live operator may set in the shell. A rehearsal is determined by its fixture, so they are removed. */
const AMBIENT_FORGE_INPUTS = /^OXIDE_/;

export interface RehearsalResult {
  deploymentEnv: DeploymentEnv;
  version: string;
  checked: RehearsalStep[];
  unchecked: string[];
  fork: { url: string; chainId: string; block: string; started: boolean };
  store: string;
  removedEnv: string[];
  deployer: Address;
  outputs: Record<string, string>;
}

interface RehearseArgs {
  deploymentEnv: DeploymentEnv;
  version: string;
  forkUrl?: string;
  rpcUrl?: string;
  forkBlock?: string;
  fixture?: string;
  store: string;
  steps: RehearsalStep[];
  stepArgv: string[];
}

export function parseRehearseArgs(args: readonly string[]): RehearseArgs {
  const split = args.indexOf('--');
  const own = split === -1 ? [...args] : args.slice(0, split);
  const stepArgv = split === -1 ? [] : [...args.slice(split + 1)];
  rejectUnknownFlags(own, OWN_FLAGS);
  rejectUnknownFlags(stepArgv, STEP_FLAGS);
  const deploymentEnv = parseDeploymentEnvFlag(own);
  const version = parseStringFlag(own, 'version');
  if (!version) {
    throw new Error('rehearse requires --version <label>.');
  }
  const forkUrl = parseStringFlag(own, 'fork-url');
  const rpcUrl = parseStringFlag(own, 'rpc-url');
  if ((forkUrl === undefined) === (rpcUrl === undefined)) {
    throw new Error('rehearse requires exactly one of --fork-url <upstream rpc> or --rpc-url <running fork>.');
  }
  const store = parseStringFlag(own, 'store');
  if (!store) {
    throw new Error('rehearse requires --store <path to the working state file>.');
  }
  const only = parseStringFlag(own, 'only');
  const to = parseStringFlag(own, 'to');
  if (only && to) {
    throw new Error('--only is mutually exclusive with --to.');
  }
  return {
    deploymentEnv,
    version: requireVersionLabel(version),
    forkUrl,
    rpcUrl,
    forkBlock: parseStringFlag(own, 'fork-block'),
    fixture: parseStringFlag(own, 'fixture'),
    store,
    steps: selectRehearsalSteps(only, to),
    stepArgv,
  };
}

/** The steps a rehearsal runs: the whole pair, an env-only prefix, or one step by name. Any other name is refused. */
export function selectRehearsalSteps(only?: string, to?: string): RehearsalStep[] {
  const known = (s: string): s is RehearsalStep => (REHEARSAL_STEPS as readonly string[]).includes(s);
  for (const [flag, value] of [
    ['only', only],
    ['to', to],
  ] as const) {
    if (value !== undefined && !known(value)) {
      throw new Error(
        `rehearse cannot run --${flag} ${value}: a rehearsal covers ${REHEARSAL_STEPS.join(', ')} only. ` +
          'The L2 and AWS steps have no fork to run against.',
      );
    }
  }
  if (only) {
    return [only as RehearsalStep];
  }
  const end = to ? REHEARSAL_STEPS.indexOf(to as RehearsalStep) : REHEARSAL_STEPS.length - 1;
  return [...REHEARSAL_STEPS.slice(0, end + 1)];
}

/** Every fixture entry the two steps read before they can broadcast. `l1-rpc-url` is written by the rehearsal. */
export function requiredFixtureEntries(
  deploymentEnv: DeploymentEnv,
  version: string,
): { parameters: string[]; secrets: string[] } {
  const profile = profileFor(deploymentEnv);
  const l1 = (k: string): string => `/oxide/${deploymentEnv}/l1/${k}`;
  const shared = (k: string): string => `/oxide/${deploymentEnv}/shared/${k}`;
  const secret = (k: string): string => `oxide/${deploymentEnv}/${k}`;
  return {
    parameters: [
      l1('chain-id'),
      l1('token-address'),
      l1('cert-manager'),
      l1('nitro-validator'),
      l1('price-feed'),
      l1('aztec-registry'),
      shared('claim-fpc/class-id'),
      shared('claim-fpc/password-hash'),
      shared('claim-fpc/salt'),
      `/oxide/${deploymentEnv}/versions/${version}/aztec-node-url`,
      FIXTURE_KEYS.aztecL1ChainId,
      FIXTURE_KEYS.aztecRegistry,
      FIXTURE_KEYS.aztecRollupVersion,
      FIXTURE_KEYS.aztecProvenCheckpoint,
    ],
    secrets: [
      secret('portal-deployer-key'),
      secret('domain-owner-key'),
      ...(profile.deploysAccountAbstraction ? [secret('paymaster-signer-key'), secret('bundler-key')] : []),
    ],
  };
}

function readParam(store: RehearsalStore, name: string): string {
  const entry = store.getParameter(name);
  if (!entry) {
    throw new Error(`rehearsal store lacks ${name}.`);
  }
  return entry.value;
}

function assertFixtureComplete(store: RehearsalStore, deploymentEnv: DeploymentEnv, version: string): void {
  const required = requiredFixtureEntries(deploymentEnv, version);
  const missing = [
    ...required.parameters.filter(name => !store.getParameter(name)).map(name => `parameter ${name}`),
    ...required.secrets.filter(id => store.getSecret(id) === undefined).map(id => `secret ${id}`),
  ];
  if (missing.length > 0) {
    throw new Error(`rehearsal fixture is incomplete: ${missing.join(', ')}.`);
  }
  const registry = readParam(store, `/oxide/${deploymentEnv}/l1/aztec-registry`);
  const fixtureRegistry = readParam(store, FIXTURE_KEYS.aztecRegistry);
  if (!same(registry, fixtureRegistry)) {
    throw new Error(
      `rehearsal fixture names two Aztec registries: l1/aztec-registry ${registry} and ${FIXTURE_KEYS.aztecRegistry} ${fixtureRegistry}.`,
    );
  }
}

/**
 * A diagnostic, not a pin: the fork follows the upstream chain's head, and the fixture's shared L1 handles must have
 * code there. A handle the upstream chain no longer has fails here by name, before any step runs. State behind an
 * address that keeps its code can still drift; that risk is accepted while the public RPC prunes historical state.
 */
async function assertFixtureHandlesOnChain(
  client: PublicClient,
  store: RehearsalStore,
  deploymentEnv: DeploymentEnv,
): Promise<void> {
  const handles = ['token-address', 'cert-manager', 'nitro-validator', 'price-feed', 'aztec-registry'].map(
    k => [`l1/${k}`, readParam(store, `/oxide/${deploymentEnv}/l1/${k}`)] as const,
  );
  for (const [name, address] of handles) {
    if (!(await hasCode(client, address))) {
      throw new Error(`fixture handle ${name}=${address} has no code on the fork.`);
    }
  }
}

/** Answers the deploy's Aztec node reads from the fixture; the live validation still runs on the answers. */
function fixtureAztecDiscovery(store: RehearsalStore): AztecDiscovery {
  return {
    nodeInfo: () =>
      Promise.resolve({
        l1ChainId: readParam(store, FIXTURE_KEYS.aztecL1ChainId),
        registry: readParam(store, FIXTURE_KEYS.aztecRegistry),
        rollupVersion: readParam(store, FIXTURE_KEYS.aztecRollupVersion),
      }),
    provenCheckpoint: () => Promise.resolve(Number(readParam(store, FIXTURE_KEYS.aztecProvenCheckpoint))),
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : undefined;
      server.close(err => (err || port === undefined ? reject(err ?? new Error('no port')) : resolve(port)));
    });
  });
}

export async function startAnvil(
  forkUrl: string,
  forkBlock: string | undefined,
  logPath: string,
): Promise<{ url: string; child: ChildProcess }> {
  const port = await freePort();
  const args = ['--fork-url', forkUrl, '--port', String(port), '--host', '127.0.0.1'];
  if (forkBlock) {
    args.push('--fork-block-number', forkBlock);
  }
  const log = openSync(logPath, 'a');
  const child = spawn(ANVIL, args, { stdio: ['ignore', log, log] });
  const url = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(url) });
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`${ANVIL} exited with ${child.exitCode} before it served requests; see ${logPath}.`);
    }
    try {
      await client.getChainId();
      return { url, child };
    } catch {
      if (Date.now() > deadline) {
        child.kill();
        throw new Error(`${ANVIL} did not answer on ${url} within 120 s; see ${logPath}.`);
      }
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

function removeAmbientForgeInputs(): string[] {
  const removed = Object.keys(process.env).filter(name => AMBIENT_FORGE_INPUTS.test(name));
  for (const name of removed) {
    delete process.env[name];
  }
  return removed;
}

const ZERO = '0x0000000000000000000000000000000000000000';

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

async function hasCode(client: PublicClient, address: string): Promise<boolean> {
  const code = await client.getCode({ address: address as Address });
  return code !== undefined && code !== '0x';
}

function expectSame(what: string, actual: string | bigint, expected: string | bigint): void {
  const equal =
    typeof actual === 'bigint' || typeof expected === 'bigint'
      ? BigInt(actual) === BigInt(expected)
      : same(actual, expected);
  if (!equal) {
    throw new Error(`${what} is ${actual}, expected ${expected}.`);
  }
}

/**
 * What the chain must show after `01-contracts`, on this run or on a store that carries an earlier run's outputs:
 * code at every recorded address, the NameRegistry pointers at this generation's modules, and the fixture's domain
 * owner as `domainOwner`.
 */
async function assertEnvPostconditions(
  client: PublicClient,
  store: RehearsalStore,
  envState: DeploymentEnvState,
): Promise<Record<string, string>> {
  const contracts = await envState.getContracts();
  if (!contracts) {
    throw new Error('01-contracts recorded no complete deployment env tuple.');
  }
  const recorded: Record<string, string> = Object.fromEntries(
    Object.entries(contracts).filter(([, address]) => address && !same(address, ZERO)),
  ) as Record<string, string>;
  for (const [name, address] of Object.entries(recorded)) {
    if (!(await hasCode(client, address))) {
      throw new Error(`01-contracts recorded ${name}=${address}, which has no code on the fork.`);
    }
  }
  const nameRegistry = contracts.nameRegistry as Address;
  expectSame('NameRegistry.resolver', await readResolver(client, nameRegistry), contracts.sipaResolver);
  expectSame(
    'NameRegistry.accountMetadataRegistry',
    await readAccountMetadataRegistry(client, nameRegistry),
    contracts.accountMetadataRegistry,
  );
  expectSame(
    'NameRegistry.registrationController',
    await readRegistrationController(client, nameRegistry),
    contracts.registrationController ?? '',
  );
  const domainOwner = privateKeyToAccount(store.getSecret(`oxide/${envState.deploymentEnv}/domain-owner-key`) as Hex);
  expectSame('NameRegistry.domainOwner', await readDomainOwner(client, nameRegistry), domainOwner.address);
  return recorded;
}

/**
 * What the chain must show after `01-l1`: code at every recorded address, the portal's pins equal to the resolved
 * inputs and the recorded tuple, the subsidy contracts bound to the portal with the configured pricing and owned
 * by the deployer, both implementations blessed,
 * and the funder allowlisted as a registration-fee beneficiary.
 */
async function assertL1Postconditions(
  client: PublicClient,
  a: { versionState: VersionState; envState: DeploymentEnvState; aztec: AztecDeployment; stepArgv: readonly string[] },
): Promise<Record<string, string>> {
  const v = a.versionState;
  const profile = profileFor(v.deploymentEnv);
  const [
    token,
    certManager,
    nitroValidator,
    priceFeed,
    sipaFactory,
    nameRegistry,
    deployerKey,
    verifiers,
    ...addresses
  ] = await Promise.all([
    v.token(),
    v.certManager(),
    v.nitroValidator(),
    v.priceFeed(),
    v.sipaFactory(),
    v.nameRegistry(),
    v.deployerKey(),
    v.getVerifiers(),
    v.getPortal(),
    v.getDepositSubsidy(),
    v.getWithdrawalSubsidy(),
    v.getProverSubsidy(),
    v.getPlainWithdrawalExecutor(),
    v.getOperationExecutor(),
    v.getFirstProverProofSubmitter(),
    v.getFpcFunder(),
    v.getDepositSIPAImplementation(),
    v.getRegistrationSIPAImplementation(),
    v.getUpdateMetadataSIPAImplementation(),
  ]);
  const [
    portal,
    depositSubsidy,
    withdrawalSubsidy,
    proverSubsidy,
    plainWithdrawalExecutor,
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    updateMetadataSIPAImplementation,
  ] = addresses.map(x => x ?? '');
  const recorded: Record<string, string> = {
    portal,
    depositSubsidy,
    withdrawalSubsidy,
    proverSubsidy,
    plainWithdrawalExecutor,
    frozenNotesRefundVerifier: verifiers?.frozenNotes ?? '',
    frozenDepositRefundVerifier: verifiers?.frozenDeposit ?? '',
    unprocessedDepositRefundVerifier: verifiers?.unprocessedDeposit ?? '',
    operationExecutor,
    firstProverProofSubmitter,
    fpcFunder,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    // A version recorded before the metadata intent has no metadata implementation; a rerun does not add one.
    ...(updateMetadataSIPAImplementation ? { updateMetadataSIPAImplementation } : {}),
  };
  for (const [name, address] of Object.entries(recorded)) {
    if (!address) {
      throw new Error(`01-l1 recorded no ${name}.`);
    }
    if (!(await hasCode(client, address))) {
      throw new Error(`01-l1 recorded ${name}=${address}, which has no code on the fork.`);
    }
  }

  const portalRead = <F extends string>(functionName: F): Promise<unknown> =>
    client.readContract({ address: portal as Address, abi: OxidePortalAbi, functionName } as never);
  const pins: Array<[string, string | bigint]> = [
    ['FPC_FUNDER', fpcFunder],
    ['FROZEN_NOTES_REFUND_VERIFIER', recorded.frozenNotesRefundVerifier],
    ['FROZEN_DEPOSIT_REFUND_VERIFIER', recorded.frozenDepositRefundVerifier],
    ['UNPROCESSED_DEPOSIT_REFUND_VERIFIER', recorded.unprocessedDepositRefundVerifier],
    ['UNDERLYING', token],
    ['TEE_CERT_MANAGER', certManager],
    ['TEE_NITRO_VALIDATOR', nitroValidator],
    ['REGISTRY', a.aztec.registry],
    ['ROLLUP_VERSION', BigInt(a.aztec.rollupVersion)],
    ['FPC_FUNDING_CUT', BigInt(profile.fpcFundingCut)],
    ['RATE', TUPLE_DEFAULTS.rate],
    ['GLOBAL_LIMIT', TUPLE_DEFAULTS.globalLimit],
  ];
  for (const [name, expected] of pins) {
    expectSame(`portal ${name}`, (await portalRead(name)) as string | bigint, expected);
  }

  const deployer = privateKeyToAccount(deployerKey as Hex).address;
  const managerRead = (address: string, abi: unknown, functionName: string): Promise<unknown> =>
    client.readContract({ address: address as Address, abi, functionName } as never);
  expectSame(
    'DepositSubsidy.PORTAL',
    (await managerRead(depositSubsidy, DepositSubsidyAbi, 'PORTAL')) as string,
    portal,
  );
  expectSame(
    'DepositSubsidy.PRICE_FEED',
    (await managerRead(depositSubsidy, DepositSubsidyAbi, 'PRICE_FEED')) as string,
    priceFeed,
  );
  expectSame(
    'PlainWithdrawalExecutor.PORTAL',
    (await managerRead(plainWithdrawalExecutor, PlainWithdrawalExecutorAbi, 'PORTAL')) as string,
    portal,
  );
  expectSame(
    'WithdrawalSubsidy.EXECUTOR',
    (await managerRead(withdrawalSubsidy, WithdrawalSubsidyAbi, 'EXECUTOR')) as string,
    plainWithdrawalExecutor,
  );
  expectSame(
    'WithdrawalSubsidy.PRICE_FEED',
    (await managerRead(withdrawalSubsidy, WithdrawalSubsidyAbi, 'PRICE_FEED')) as string,
    priceFeed,
  );
  expectSame('ProverSubsidy.PORTAL', (await managerRead(proverSubsidy, ProverSubsidyAbi, 'PORTAL')) as string, portal);
  for (const [label, address, abi] of [
    ['DepositSubsidy', depositSubsidy, DepositSubsidyAbi],
    ['WithdrawalSubsidy', withdrawalSubsidy, WithdrawalSubsidyAbi],
    ['ProverSubsidy', proverSubsidy, ProverSubsidyAbi],
  ] as const) {
    expectSame(`${label} owner`, (await managerRead(address, abi, 'owner')) as string, deployer);
  }
  const depositConfig = (await managerRead(depositSubsidy, DepositSubsidyAbi, '$depositConfig')) as [
    bigint,
    bigint,
    bigint,
  ];
  expectSame(
    'DepositSubsidy.$depositConfig.approximateMinProfit',
    depositConfig[0],
    TUPLE_DEFAULTS.depositConfig.approximateMinProfit,
  );
  expectSame('DepositSubsidy.$depositConfig.max', depositConfig[1], TUPLE_DEFAULTS.depositConfig.max);
  expectSame('DepositSubsidy.$depositConfig.minFee', depositConfig[2], TUPLE_DEFAULTS.depositConfig.minFee);
  const pricing = readPricingConfigEnv(a.stepArgv, profile.l1Token === 'deploy-test' ? TESTNET_PRICING : undefined);
  for (const [flow, wanted] of flowPricing(pricingFromEnv(pricing))) {
    const [startPriceWei, maxSubsidy] = (await client.readContract({
      address: withdrawalSubsidy as Address,
      abi: WithdrawalSubsidyAbi,
      functionName: '$flowPricing',
      args: [flow],
    } as never)) as [bigint, bigint];
    expectSame(
      `WithdrawalSubsidy.$flowPricing(${EXECUTOR_FLOW[flow]}).startPriceWei`,
      startPriceWei,
      wanted.startPriceWei,
    );
    expectSame(`WithdrawalSubsidy.$flowPricing(${EXECUTOR_FLOW[flow]}).maxSubsidy`, maxSubsidy, wanted.maxSubsidy);
  }
  expectSame(
    'ProverSubsidy.$subsidyPerProverClaim',
    (await managerRead(proverSubsidy, ProverSubsidyAbi, '$subsidyPerProverClaim')) as bigint,
    BigInt(pricing[PRICING_ENV.subsidyPerProverClaim] ?? '0'),
  );

  await assertImplementationsBlessed(client, {
    sipaFactory: sipaFactory as Address,
    portal: portal as Address,
    depositSIPAImplementation: depositSIPAImplementation as Address,
    registrationSIPAImplementation: registrationSIPAImplementation as Address,
    updateMetadataSIPAImplementation: (updateMetadataSIPAImplementation || undefined) as Address | undefined,
    nameRegistry: nameRegistry as Address,
  });
  return recorded;
}

async function rehearse(args: readonly string[]): Promise<RehearsalResult> {
  const a = parseRehearseArgs(args);
  const { deploymentEnv, version } = a;
  requireTools([ANVIL]);
  const removedEnv = removeAmbientForgeInputs();

  const store = a.fixture ? RehearsalStore.fromFixture(a.fixture, a.store) : RehearsalStore.open(a.store);
  assertFixtureComplete(store, deploymentEnv, version);
  const versionState = new VersionState(version, store.ssmClient(), store.secretsClient(), deploymentEnv);
  const envState = new DeploymentEnvState(deploymentEnv, store.ssmClient(), store.secretsClient());

  const storeName = basename(a.store, extname(a.store));
  const anvil = a.forkUrl
    ? await startAnvil(a.forkUrl, a.forkBlock, join(dirname(a.store), `${storeName}.anvil.log`))
    : undefined;
  const rpcUrl = anvil?.url ?? a.rpcUrl!;
  try {
    const chainId = await chainGuard(versionState, rpcUrl);
    store.setSecret(`oxide/${deploymentEnv}/l1-rpc-url`, rpcUrl);
    const client = createPublicClient({ transport: http(rpcUrl) });
    const block = String(await client.getBlockNumber());
    await assertFixtureHandlesOnChain(client, store, deploymentEnv);

    const keys = requiredFixtureEntries(deploymentEnv, version).secrets.map(id => store.getSecret(id)! as Hex);
    for (const key of keys) {
      const { address } = privateKeyToAccount(key);
      await client.request({
        method: 'anvil_setBalance' as never,
        params: [address, `0x${parseEther('100').toString(16)}`] as never,
      });
    }
    const deployer = privateKeyToAccount(store.getSecret(`oxide/${deploymentEnv}/portal-deployer-key`)! as Hex).address;

    const aztec = fixtureAztecDiscovery(store);
    const deps: StepDeps = { versionState, envState, aztec };
    const outputs: Record<string, string> = {};
    const checked: RehearsalStep[] = [];
    if (a.steps[0] === '01-l1') {
      console.error(
        `\n════════ rehearse 01-contracts: reusing the store's outputs, checked on fork ${rpcUrl} ════════`,
      );
      Object.assign(outputs, await assertEnvPostconditions(client, store, envState));
    }
    for (const step of a.steps) {
      console.error(`\n════════ rehearse ${step} on fork ${rpcUrl} (chain ${chainId}) ════════`);
      const envArgv = ['--deployment-env', deploymentEnv, ...flagsFor(a.stepArgv, ENV_STEP_FLAGS)];
      if (step === '01-contracts') {
        await runDeploymentEnvStep(step, { deploymentEnv, force: a.stepArgv.includes('--force'), deps, argv: envArgv });
        Object.assign(outputs, await assertEnvPostconditions(client, store, envState));
      } else {
        const versionArgv = [
          '--deployment-env',
          deploymentEnv,
          '--version',
          version,
          '--yes',
          ...flagsFor(a.stepArgv, VERSION_STEP_FLAGS),
        ];
        await runVersionStep(step, parseDeployArgs(versionArgv), deploymentEnv, deps, versionArgv);
        Object.assign(
          outputs,
          await assertL1Postconditions(client, {
            versionState,
            envState,
            aztec: await aztec.nodeInfo('', undefined),
            stepArgv: a.stepArgv,
          }),
        );
      }
      checked.push(step);
    }
    const unchecked = [
      ...REHEARSAL_STEPS.filter(s => !checked.includes(s)),
      '02-ens',
      '03-resolver-signup',
      '04-services',
      '06-l1-observer',
      '02-l2',
      '03-enclave-fleet',
      '04-register',
      '05-manifest',
      '06-relayer',
      '07-resolver-cutover',
      '08-fund-subsidies',
      '09-smoke',
    ];
    return {
      deploymentEnv,
      version,
      checked,
      unchecked,
      fork: { url: rpcUrl, chainId, block, started: anvil !== undefined },
      store: a.store,
      removedEnv,
      deployer,
      outputs,
    };
  } finally {
    anvil?.child.kill();
  }
}

export async function rehearseCommand(args: readonly string[]): Promise<void> {
  const result = await rehearse(args);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
