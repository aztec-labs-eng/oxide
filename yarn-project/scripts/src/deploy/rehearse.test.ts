import { PlainWithdrawalExecutorAbi, SIPAFactoryAbi, WithdrawalSubsidyAbi } from '@oxide/l1-contracts';

import { describe, expect, it, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Address, type Hex, createPublicClient, getContractAddress, http, pad, parseTransaction } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  REHEARSAL_STEPS,
  type RehearsalResult,
  parseRehearseArgs,
  requiredFixtureEntries,
  selectRehearsalSteps,
  startAnvil,
} from './rehearse.js';
import {
  CREATE2_DEPLOYER,
  ENV_SCOPED,
  EXECUTOR_FLOW,
  TUPLE_NODES,
  type TupleAddresses,
  type TupleInputs,
  create2Address,
  tupleInitcode,
  tupleSalt,
} from './steps/l1_tuple.js';

describe('rehearse argument rules', () => {
  it('runs the whole pair, an env-only prefix, or one step, and refuses every other step', () => {
    expect(selectRehearsalSteps()).toEqual([...REHEARSAL_STEPS]);
    expect(selectRehearsalSteps(undefined, '01-contracts')).toEqual(['01-contracts']);
    expect(selectRehearsalSteps('01-l1')).toEqual(['01-l1']);
    expect(() => selectRehearsalSteps('02-l2')).toThrow(/cannot run --only 02-l2/);
    expect(() => selectRehearsalSteps(undefined, '05-manifest')).toThrow(/cannot run --to 05-manifest/);
  });

  it('requires the account-abstraction keys only where the profile provisions the paymaster', () => {
    expect(requiredFixtureEntries('staging', 'v9').secrets).toHaveLength(4);
    expect(requiredFixtureEntries('prod', 'v3').secrets).toHaveLength(2);
    expect(requiredFixtureEntries('prod', 'v3').parameters).toContain('/oxide/prod/versions/v3/aztec-node-url');
    expect(requiredFixtureEntries('prod', 'v3').parameters).toContain('/rehearsal/aztec/l1-chain-id');
  });

  it('requires exactly one chain source and a store, and passes step flags after --', () => {
    const base = ['--deployment-env', 'staging', '--version', 'v9', '--store', 's.json'];
    expect(() => parseRehearseArgs(base)).toThrow(/exactly one of --fork-url/);
    expect(() => parseRehearseArgs([...base, '--fork-url', 'a', '--rpc-url', 'b'])).toThrow(/exactly one of/);
    const parsed = parseRehearseArgs([...base, '--rpc-url', 'http://x', '--', '--registration-min', '1']);
    expect(parsed.stepArgv).toEqual(['--registration-min', '1']);
    expect(parsed.steps).toEqual([...REHEARSAL_STEPS]);
  });

  it('refuses a step flag neither rehearsed step reads, as the live parser does', () => {
    const base = ['--deployment-env', 'staging', '--version', 'v9', '--store', 's.json', '--rpc-url', 'http://x'];
    expect(() => parseRehearseArgs([...base, '--', '--typo'])).toThrow(/unknown flag --typo/);
    expect(() => parseRehearseArgs([...base, '--typo'])).toThrow(/unknown flag --typo/);
    expect(() => parseRehearseArgs([...base, '--', '--preserve-legacy-settlement'])).toThrow(/unknown flag/);
    expect(() => parseRehearseArgs([...base, '--only', '01-l1', '--to', '01-l1'])).toThrow(/mutually exclusive/);
  });
});

/**
 * The fork suite runs when `OXIDE_FORK_URL` names a Sepolia RPC and the pinned toolchain is on PATH. It runs the
 * built CLI as a child process, so `yarn build` must precede it, and it reads the chain through its own anvil so
 * the assertions see the same fork the child wrote to.
 */
const FORK_URL = process.env.OXIDE_FORK_URL;
const describeFork = FORK_URL ? describe : describe.skip;

const PACKAGE_DIR = process.cwd();
const REPO_ROOT = resolve(PACKAGE_DIR, '..', '..');
const CLI = join(PACKAGE_DIR, 'dest', 'deploy', 'cli.js');
const FIXTURE = join(REPO_ROOT, 'deploy', 'rehearsal', 'staging.json');
const ENV = 'staging';
const VERSION = 'v9';
const DEPLOYER_KEY = JSON.parse(readFileSync(FIXTURE, 'utf8')).secrets[`oxide/${ENV}/portal-deployer-key`] as Hex;
const DEPLOYER = privateKeyToAccount(DEPLOYER_KEY).address;
/** The staging v9 SIPA factory was recorded before the metadata intent, so it decodes two intents. Live on Sepolia. */
const TWO_INTENT_FACTORY = JSON.parse(
  readFileSync(join(REPO_ROOT, 'deployments', 'snapshots', 'staging-v9.json'), 'utf8'),
).sipaFactory as Address;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  result?: RehearsalResult;
}

/** One `bless` on the SIPA factory per intent implementation the tuple deploys. */
const BLESSING_TXS = TUPLE_NODES.filter(node => node.endsWith('SIPAImplementation')).length;
/** `depositSubsidy.setDepositConfig`, once. */
const DEPOSIT_CONFIG_TXS = 1;
/** `withdrawalSubsidy.setFlowPricing`, once per executor flow. */
const FLOW_PRICING_TXS = EXECUTOR_FLOW.length;
/** `proverSubsidy.setSubsidy`, once. */
const PROVER_SUBSIDY_TXS = 1;
/** Every binding of one full apply. Ownership transfers are not here: the rehearsal leaves the deployer owning. */
const BINDING_TXS = BLESSING_TXS + DEPOSIT_CONFIG_TXS + FLOW_PRICING_TXS + PROVER_SUBSIDY_TXS;
/**
 * Contracts a second version deploys beside the first: the nodes whose salt carries the version label, so a new
 * label moves their address. The env-scoped nodes keep theirs and are already on chain, so they cost no transaction.
 */
const VERSION_SCOPED_TXS = TUPLE_NODES.filter(
  node =>
    tupleSalt({ deploymentEnv: ENV, version: VERSION }, node) !==
    tupleSalt({ deploymentEnv: ENV, version: 'v10' }, node),
).length;
/** Deployer transactions of one full version-layer apply: every contract, then the bindings (no ownership transfer). */
const FULL_APPLY_TXS = TUPLE_NODES.length + BINDING_TXS;
/** The refused creation below is the WithdrawalSubsidy, so every contract before it in the tuple lands. */
const CONTRACTS_BEFORE_REFUSAL = TUPLE_NODES.indexOf('withdrawalSubsidy');
const CONTRACTS_AFTER_REFUSAL = TUPLE_NODES.length - CONTRACTS_BEFORE_REFUSAL;

/** Runs the built CLI as a child and keeps this process's event loop free, so the proxy below can serve it. */
function runRehearse(args: string[], version: string = VERSION): Promise<Run> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('node', [CLI, 'rehearse', '--deployment-env', ENV, '--version', version, ...args], {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => child.kill('SIGKILL'), 8 * 60_000);
    child.on('error', reject);
    child.on('close', status => {
      clearTimeout(timer);
      const start = stdout.lastIndexOf('{\n  "deploymentEnv"');
      const result = status === 0 && start >= 0 ? (JSON.parse(stdout.slice(start)) as RehearsalResult) : undefined;
      resolvePromise({ status, stdout, stderr, result });
    });
  });
}

function workDir(): string {
  return mkdtempSync(join(tmpdir(), 'oxide-rehearsal-'));
}

function storeParameters(storePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(storePath, 'utf8')).parameters as Record<string, unknown>;
}

function expectExit(run: Run, status: number): void {
  if (run.status !== status) {
    throw new Error(`rehearse exited ${run.status}, expected ${status}. stderr tail:\n${run.stderr.slice(-4000)}`);
  }
}

/** The anvil test deployer is a public account with a Sepolia history, so every count is a delta from this. */
function nonce(url: string, address: Address = DEPLOYER): Promise<number> {
  return createPublicClient({ transport: http(url) }).getTransactionCount({ address });
}

/**
 * Forge sends a broadcast's transactions concurrently, so a refused transaction's follower can reach anvil's queue
 * with a nonce gap. Drop it, or the next run's transaction at that nonce collides with it.
 */
async function dropQueued(url: string): Promise<void> {
  await createPublicClient({ transport: http(url) }).request({ method: 'anvil_dropAllTransactions' as never });
}

async function hasCode(url: string, address: string): Promise<boolean> {
  const code = await createPublicClient({ transport: http(url) }).getCode({ address: address as Address });
  return code !== undefined && code !== '0x';
}

/**
 * Env-scoped nodes except the funder, in deploy order. Their address depends only on the deployment env and the
 * bytecode, so a live staging deploy on Sepolia creates them at the addresses this rehearsal predicts. The funder's
 * creation code takes the fixture's inputs, so its address is not an address of a live deploy.
 */
const SHARED_NODES = TUPLE_NODES.filter(n => ENV_SCOPED.has(n) && n !== 'fpcFunder');

/**
 * Starts a fork of the live Sepolia head as a chain where the fixture's deployment env is new. It removes the live
 * staging contracts at the shared addresses, with their nonce, so a CREATE2 deploy can land there again.
 */
async function startFreshAnvil(dir: string): Promise<Awaited<ReturnType<typeof startAnvil>>> {
  const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
  try {
    const client = createPublicClient({ transport: http(anvil.url) });
    const inputs = { deploymentEnv: ENV, version: VERSION } as TupleInputs;
    const addresses: Partial<TupleAddresses> = {};
    for (const node of SHARED_NODES) {
      addresses[node] = create2Address(tupleSalt(inputs, node), tupleInitcode(node, inputs, addresses));
      await client.request({ method: 'anvil_setCode' as never, params: [addresses[node], '0x'] as never });
      await client.request({ method: 'anvil_setNonce' as never, params: [addresses[node], '0x0'] as never });
    }
    return anvil;
  } catch (error) {
    anvil.child.kill();
    throw error;
  }
}

/**
 * A JSON-RPC proxy in the test process. It forwards to the fork and, once armed, answers every
 * `eth_sendRawTransaction` after the allowed nonce with an error, so the deploy fails between two mined
 * transactions the way a provider outage does.
 */
interface RpcCall {
  id: unknown;
  method: string;
  params?: unknown[];
}

class FailingRpcProxy {
  private server!: Server;
  url!: string;
  /** When set, a raw transaction with a nonce above this is refused. Forge sends a broadcast's transactions
   *  concurrently, so a count would depend on arrival order; the nonce does not. */
  allowNonceUpTo: number | undefined;
  /** When set, a contract creation whose init code starts with this prefix is refused, whatever its nonce. */
  refuseInitCodePrefix: Hex | undefined;
  readonly refused: number[] = [];
  /** Every raw transaction the proxy saw, as `<nonce>:<to>`; a test reads it when a refusal did not happen. */
  readonly seen: string[] = [];

  constructor(private readonly upstream: string) {}

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r));
    const address = this.server.address();
    this.url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  }

  stop(): Promise<void> {
    return new Promise(r => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.forward(req, res);
    } catch (err: unknown) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`rehearsal proxy: ${(err as Error).stack ?? String(err)}`);
    }
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RpcCall | RpcCall[];
    const calls = Array.isArray(parsed) ? parsed : [parsed];
    const answers = await Promise.all(calls.map(call => this.answer(call)));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(parsed) ? answers : answers[0]));
  }

  private async answer(call: RpcCall): Promise<unknown> {
    if (call.method === 'eth_sendRawTransaction') {
      const tx = parseTransaction(call.params?.[0] as Hex);
      const nonce = Number(tx.nonce);
      this.seen.push(`${nonce}:${tx.to ?? 'create'}`);
      const overNonce = this.allowNonceUpTo !== undefined && nonce > this.allowNonceUpTo;
      // A CREATE2 deploy is a call to the deterministic deployer whose data is the 32-byte salt then the init code.
      const viaDeployer = typeof tx.to === 'string' && tx.to.toLowerCase() === CREATE2_DEPLOYER.toLowerCase();
      const creation = tx.to === undefined || tx.to === null || viaDeployer;
      const initCode: Hex = viaDeployer ? `0x${(tx.data ?? '0x').slice(66)}` : (tx.data ?? '0x');
      const refusedCode =
        this.refuseInitCodePrefix !== undefined && creation && initCode.startsWith(this.refuseInitCodePrefix);
      if (overNonce || refusedCode) {
        // Forge sends a broadcast's transactions concurrently; a refused creation must take its followers with it.
        this.allowNonceUpTo = Math.min(this.allowNonceUpTo ?? Number.MAX_SAFE_INTEGER, nonce - 1);
        this.refused.push(nonce);
        return { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'rehearsal: injected send failure' } };
      }
    }
    const upstream = await fetch(this.upstream, {
      method: 'POST',
      body: JSON.stringify(call),
      headers: { 'content-type': 'application/json' },
    });
    return upstream.json();
  }
}

describeFork('rehearse on a Sepolia fork', () => {
  jest.setTimeout(15 * 60_000);

  it('deploys the env tuple and the label tuple on the fork and every recorded address holds code there', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    try {
      const store = join(dir, 'store.json');
      const nonceBefore = await nonce(anvil.url);
      const run = await runRehearse(['--rpc-url', anvil.url, '--fixture', FIXTURE, '--store', store]);
      expectExit(run, 0);
      expect(run.result?.checked).toEqual(['01-contracts', '01-l1']);
      expect(run.result?.unchecked).not.toContain('01-l1');
      expect(run.result?.fork.started).toBe(false);
      expect(run.result?.outputs.updateMetadataSIPAImplementation).toBeDefined();

      for (const [name, address] of Object.entries(run.result!.outputs)) {
        expect(`${name}:${await hasCode(anvil.url, address)}`).toBe(`${name}:true`);
      }
      const parameters = storeParameters(store);
      expect(parameters[`/oxide/${ENV}/shared/name-registry`]).toBeDefined();
      expect(parameters[`/oxide/${ENV}/versions/${VERSION}/portal`]).toBeDefined();
      expect((await nonce(anvil.url)) - nonceBefore).toBeGreaterThan(20);
    } finally {
      anvil.child.kill();
    }
  });

  it('refuses an invalid --registration-min before any transaction', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    try {
      const store = join(dir, 'store.json');
      const nonceBefore = await nonce(anvil.url);
      const run = await runRehearse([
        '--rpc-url',
        anvil.url,
        '--fixture',
        FIXTURE,
        '--store',
        store,
        '--',
        '--registration-min',
        '1',
      ]);
      expectExit(run, 1);
      expect(run.stderr).toMatch(/--registration-min 1 disagrees with the 'staging' profile/);
      expect(await nonce(anvil.url)).toBe(nonceBefore);
      expect(storeParameters(store)[`/oxide/${ENV}/shared/name-registry`]).toBeUndefined();
    } finally {
      anvil.child.kill();
    }
  });

  it('completes an interrupted apply at the predicted addresses and deploys nothing twice', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    const proxy = new FailingRpcProxy(anvil.url);
    await proxy.start();
    try {
      const store = join(dir, 'store.json');
      const envRun = await runRehearse([
        '--rpc-url',
        proxy.url,
        '--fixture',
        FIXTURE,
        '--store',
        store,
        '--to',
        '01-contracts',
      ]);
      expectExit(envRun, 0);
      expect(envRun.result?.unchecked).toContain('01-l1');
      const nonceBefore = await nonce(anvil.url);
      // The first contract lands; everything after it is refused.
      proxy.allowNonceUpTo = nonceBefore;
      const partial = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(partial, 1);
      await dropQueued(anvil.url);
      expect(await nonce(anvil.url)).toBe(nonceBefore + 1);
      expect(storeParameters(store)[`/oxide/${ENV}/versions/${VERSION}/portal`]).toBeUndefined();
      proxy.allowNonceUpTo = undefined;
      const rerun = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(rerun, 0);
      expect((await nonce(anvil.url)) - nonceBefore).toBe(FULL_APPLY_TXS);
      for (const [name, address] of Object.entries(rerun.result!.outputs)) {
        expect(`${name}:${await hasCode(anvil.url, address)}`).toBe(`${name}:true`);
      }
    } finally {
      await proxy.stop();
      anvil.child.kill();
    }
  });

  it('refuses a two-intent SIPA factory before any transaction', async () => {
    const dir = workDir();
    const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
    try {
      const store = join(dir, 'store.json');
      const envRun = await runRehearse([
        '--rpc-url',
        anvil.url,
        '--fixture',
        FIXTURE,
        '--store',
        store,
        '--to',
        '01-contracts',
      ]);
      expectExit(envRun, 0);
      // The environment's own factory decodes three intents. Point the version at the live v9 factory instead and hand
      // its owner slot to the rehearsal deployer, so the blessing preflight reaches the factory's enum decoder.
      const doc = JSON.parse(readFileSync(store, 'utf8'));
      doc.parameters[`/oxide/${ENV}/shared/sipa-factory`] = { value: TWO_INTENT_FACTORY, type: 'String' };
      writeFileSync(store, JSON.stringify(doc));
      const client = createPublicClient({ transport: http(anvil.url) });
      await client.request({
        method: 'anvil_setStorageAt' as never,
        params: [TWO_INTENT_FACTORY, '0x0', pad(DEPLOYER, { size: 32 })] as never,
      });
      expect(
        await client.readContract({ address: TWO_INTENT_FACTORY, abi: SIPAFactoryAbi, functionName: 'owner' }),
      ).toBe(DEPLOYER);
      const nonceBefore = await nonce(anvil.url);
      const refused = await runRehearse(['--rpc-url', anvil.url, '--store', store, '--only', '01-l1']);
      expectExit(refused, 1);
      expect(refused.stderr).toMatch(/decodes two intents/);
      expect(refused.stderr).toMatch(/Nothing was deployed/);
      expect(await nonce(anvil.url)).toBe(nonceBefore);
      const portal = /^\s*portal\s+(0x[0-9a-fA-F]{40})\s+to deploy/m.exec(refused.stderr)?.[1];
      expect(portal).toBeDefined();
      expect(await hasCode(anvil.url, portal!)).toBe(false);
    } finally {
      anvil.child.kill();
    }
  });

  it('completes a tuple whose subsidy creation failed, then completes a recorded tuple from the chain', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    const proxy = new FailingRpcProxy(anvil.url);
    await proxy.start();
    try {
      const store = join(dir, 'store.json');
      const envRun = await runRehearse([
        '--rpc-url',
        proxy.url,
        '--fixture',
        FIXTURE,
        '--store',
        store,
        '--to',
        '01-contracts',
      ]);
      expectExit(envRun, 0);

      const artifact = join(REPO_ROOT, 'l1-contracts', 'out', 'WithdrawalSubsidy.sol', 'WithdrawalSubsidy.json');
      const initCode = JSON.parse(readFileSync(artifact, 'utf8')).bytecode.object as Hex;
      proxy.refuseInitCodePrefix = initCode.slice(0, 202) as Hex;
      const nonceStart = await nonce(anvil.url);
      const partial = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(partial, 1);
      expect(proxy.refused.length).toBeGreaterThan(0);
      await dropQueued(anvil.url);
      // Every contract before the WithdrawalSubsidy landed before its creation was refused; nothing is recorded yet.
      expect((await nonce(anvil.url)) - nonceStart).toBe(CONTRACTS_BEFORE_REFUSAL);
      expect(storeParameters(store)[`/oxide/${ENV}/versions/${VERSION}/portal`]).toBeUndefined();

      // The rerun predicts the same addresses, reuses what landed, deploys the rest and runs the bindings.
      proxy.refuseInitCodePrefix = undefined;
      proxy.allowNonceUpTo = undefined;
      const nonceBefore = await nonce(anvil.url);
      const rerun = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(rerun, 0);
      expect((await nonce(anvil.url)) - nonceBefore).toBe(CONTRACTS_AFTER_REFUSAL + BINDING_TXS);
      const recorded = storeParameters(store) as Record<string, { value: string } | undefined>;
      const portal = recorded[`/oxide/${ENV}/versions/${VERSION}/portal`]!.value;
      const subsidy = recorded[`/oxide/${ENV}/versions/${VERSION}/withdrawal-subsidy`]!.value as Address;
      const executor = recorded[`/oxide/${ENV}/versions/${VERSION}/plain-withdrawal-executor`]!.value as Address;
      const chainClient = createPublicClient({ transport: http(anvil.url) });
      const read = (address: Address, abi: unknown, functionName: string): Promise<unknown> =>
        chainClient.readContract({ address, abi, functionName } as never);
      // The subsidy has no portal of its own; it pays through the executor, which is the one bound to the portal.
      expect(String(await read(executor, PlainWithdrawalExecutorAbi, 'PORTAL')).toLowerCase()).toBe(
        portal.toLowerCase(),
      );
      expect(String(await read(subsidy, WithdrawalSubsidyAbi, 'EXECUTOR')).toLowerCase()).toBe(executor.toLowerCase());
      expect(String(await read(subsidy, WithdrawalSubsidyAbi, 'owner')).toLowerCase()).toBe(DEPLOYER.toLowerCase());

      // A complete record broadcasts nothing from either signer.
      const nonceComplete = await nonce(anvil.url);
      const complete = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(complete, 0);
      expect(await nonce(anvil.url)).toBe(nonceComplete);
      for (const key of Object.keys(recorded)) {
        expect(`${key}=${(storeParameters(store) as Record<string, { value: string } | undefined>)[key]?.value}`).toBe(
          `${key}=${recorded[key]?.value}`,
        );
      }

      // A partial record (portal present, executor absent) is refused before any broadcast.
      const executorKey = `/oxide/${ENV}/versions/${VERSION}/operation-executor`;
      const withoutExecutor = JSON.parse(readFileSync(store, 'utf8'));
      const executorEntry = withoutExecutor.parameters[executorKey];
      delete withoutExecutor.parameters[executorKey];
      writeFileSync(store, JSON.stringify(withoutExecutor));
      const partialRecord = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(partialRecord, 1);
      expect(partialRecord.stderr).toMatch(/records portal 0x[0-9a-fA-F]{40} but no operationExecutor\./);
      expect(await nonce(anvil.url)).toBe(nonceComplete);
      withoutExecutor.parameters[executorKey] = executorEntry;
      writeFileSync(store, JSON.stringify(withoutExecutor));

      // A recorded address with code that is not bound to this portal stops the run before any broadcast.
      const managerKey = `/oxide/${ENV}/versions/${VERSION}/plain-withdrawal-executor`;
      const wrongContract = JSON.parse(readFileSync(store, 'utf8'));
      wrongContract.parameters[managerKey].value = executorEntry.value;
      writeFileSync(store, JSON.stringify(wrongContract));
      const unbound = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(unbound, 1);
      expect(unbound.stderr).toMatch(/recorded tuple: plainWithdrawalExecutor\.PORTAL could not be read/);
      expect(await nonce(anvil.url)).toBe(nonceComplete);

      // A recorded address the chain does not confirm stops the run before any broadcast.
      const stored = JSON.parse(readFileSync(store, 'utf8'));
      const phantom = getContractAddress({ from: DEPLOYER, nonce: BigInt(nonceComplete + 1000) });
      stored.parameters[managerKey].value = phantom;
      writeFileSync(store, JSON.stringify(stored));
      const denied = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(denied, 1);
      expect(denied.stderr).toMatch(new RegExp(`records plainWithdrawalExecutor=${phantom}, which has no code`));
      expect(await nonce(anvil.url)).toBe(nonceComplete);
    } finally {
      await proxy.stop();
      anvil.child.kill();
    }
  });

  it('adopts a subsidy contract whose creation landed but whose bindings did not, and deploys a second version beside the first', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    const proxy = new FailingRpcProxy(anvil.url);
    await proxy.start();
    try {
      const store = join(dir, 'store.json');
      const envRun = await runRehearse([
        '--rpc-url',
        proxy.url,
        '--fixture',
        FIXTURE,
        '--store',
        store,
        '--to',
        '01-contracts',
      ]);
      expectExit(envRun, 0);
      // Every contract lands; the first binding is refused, so the subsidies exist with no record of them.
      const nonceBefore = await nonce(anvil.url);
      proxy.allowNonceUpTo = nonceBefore + FULL_APPLY_TXS - BINDING_TXS - 1;
      const afterCreation = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(afterCreation, 1);
      await dropQueued(anvil.url);
      expect((await nonce(anvil.url)) - nonceBefore).toBe(FULL_APPLY_TXS - BINDING_TXS);
      expect(storeParameters(store)[`/oxide/${ENV}/versions/${VERSION}/withdrawal-subsidy`]).toBeUndefined();

      proxy.allowNonceUpTo = undefined;
      const nonceRerun = await nonce(anvil.url);
      const rerun = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(rerun, 0);
      expect((await nonce(anvil.url)) - nonceRerun).toBe(BINDING_TXS);
      const v9 = rerun.result!.outputs;
      expect(await hasCode(anvil.url, v9.withdrawalSubsidy)).toBe(true);

      // A second version on the same deployment env reuses the env-scoped contracts and deploys its own generation.
      const nonceV10 = await nonce(anvil.url);
      const v10Run = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1'], 'v10');
      expectExit(v10Run, 0);
      const v10 = v10Run.result!.outputs;
      for (const shared of [
        'frozenNotesRefundVerifier',
        'frozenDepositRefundVerifier',
        'unprocessedDepositRefundVerifier',
        'operationExecutor',
        'fpcFunder',
      ]) {
        expect(`${shared}=${v10[shared].toLowerCase()}`).toBe(`${shared}=${v9[shared].toLowerCase()}`);
      }
      for (const own of ['portal', 'depositSubsidy', 'withdrawalSubsidy', 'depositSIPAImplementation']) {
        expect(v10[own].toLowerCase()).not.toBe(v9[own].toLowerCase());
      }
      expect((await nonce(anvil.url)) - nonceV10).toBe(VERSION_SCOPED_TXS + BINDING_TXS);
    } finally {
      await proxy.stop();
      anvil.child.kill();
    }
  });

  it('refuses a version deploy whose Aztec node settles on another L1 before any transaction', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    try {
      const fixture = join(dir, 'fixture.json');
      copyFileSync(FIXTURE, fixture);
      const doc = JSON.parse(readFileSync(fixture, 'utf8'));
      doc.parameters['/rehearsal/aztec/l1-chain-id'].value = '1';
      writeFileSync(fixture, JSON.stringify(doc));

      const store = join(dir, 'store.json');
      const envRun = await runRehearse([
        '--rpc-url',
        anvil.url,
        '--fixture',
        fixture,
        '--store',
        store,
        '--to',
        '01-contracts',
      ]);
      expectExit(envRun, 0);
      const nonceBefore = await nonce(anvil.url);
      const run = await runRehearse(['--rpc-url', anvil.url, '--store', store, '--only', '01-l1']);
      expectExit(run, 1);
      expect(run.stderr).toMatch(/Aztec node reports L1 chain id 1, but staging expects 11155111/);
      expect(await nonce(anvil.url)).toBe(nonceBefore);
      expect(storeParameters(store)[`/oxide/${ENV}/versions/${VERSION}/portal`]).toBeUndefined();

      const stored = JSON.parse(readFileSync(store, 'utf8'));
      stored.parameters[`/oxide/${ENV}/versions/${VERSION}/portal`] =
        stored.parameters[`/oxide/${ENV}/shared/name-registry`];
      writeFileSync(store, JSON.stringify(stored));
      const rerun = await runRehearse(['--rpc-url', anvil.url, '--store', store, '--only', '01-l1']);
      expectExit(rerun, 1);
      expect(rerun.stderr).toMatch(/Aztec node reports L1 chain id 1, but staging expects 11155111/);
      expect(await nonce(anvil.url)).toBe(nonceBefore);
    } finally {
      anvil.child.kill();
    }
  });

  it('refuses a fork whose chain id is not the fixture chain id before any transaction', async () => {
    const dir = workDir();
    const anvil = await startFreshAnvil(dir);
    try {
      const fixture = join(dir, 'fixture.json');
      copyFileSync(FIXTURE, fixture);
      const doc = JSON.parse(readFileSync(fixture, 'utf8'));
      doc.parameters[`/oxide/${ENV}/l1/chain-id`].value = '1';
      writeFileSync(fixture, JSON.stringify(doc));

      const store = join(dir, 'store.json');
      const nonceBefore = await nonce(anvil.url);
      const run = await runRehearse(['--rpc-url', anvil.url, '--fixture', fixture, '--store', store]);
      expectExit(run, 1);
      expect(run.stderr).toMatch(/chain-id guard: RPC reports 11155111, but staging expects 1/);
      expect(await nonce(anvil.url)).toBe(nonceBefore);
      expect(existsSync(store)).toBe(true);
    } finally {
      anvil.child.kill();
    }
  });
});
