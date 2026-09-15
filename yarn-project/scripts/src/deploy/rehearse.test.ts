import { describe, expect, it, jest } from '@jest/globals';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type Address, type Hex, createPublicClient, getContractAddress, http, parseTransaction } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  REHEARSAL_STEPS,
  type RehearsalResult,
  parseRehearseArgs,
  requiredFixtureEntries,
  selectRehearsalSteps,
  startAnvil,
} from './rehearse.js';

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

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  result?: RehearsalResult;
}

/** Runs the built CLI as a child and keeps this process's event loop free, so the proxy below can serve it. */
function runRehearse(args: string[]): Promise<Run> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('node', [CLI, 'rehearse', '--deployment-env', ENV, '--version', VERSION, ...args], {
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

async function hasCode(url: string, address: string): Promise<boolean> {
  const code = await createPublicClient({ transport: http(url) }).getCode({ address: address as Address });
  return code !== undefined && code !== '0x';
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
  readonly refused: number[] = [];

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
    if (call.method === 'eth_sendRawTransaction' && this.allowNonceUpTo !== undefined) {
      const nonce = Number(parseTransaction(call.params?.[0] as Hex).nonce);
      if (nonce > this.allowNonceUpTo) {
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
    const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
    try {
      const store = join(dir, 'store.json');
      const nonceBefore = await nonce(anvil.url);
      const run = await runRehearse(['--rpc-url', anvil.url, '--fixture', FIXTURE, '--store', store]);
      expectExit(run, 0);
      expect(run.result?.checked).toEqual(['01-contracts', '01-l1']);
      expect(run.result?.unchecked).not.toContain('01-l1');
      expect(run.result?.fork.started).toBe(false);
      expect(run.result?.forgeOutDir).toMatch(/^rehearsal\/store-[0-9a-f]{8}$/);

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
    const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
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

  it('characterizes a partial 01-l1 broadcast: the mined Pool is orphaned and the rerun deploys a second one', async () => {
    const dir = workDir();
    const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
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
      const firstPool = getContractAddress({ from: DEPLOYER, nonce: BigInt(nonceBefore) });

      proxy.allowNonceUpTo = nonceBefore;
      const partial = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expect(partial.status).not.toBe(0);
      expect(proxy.refused.length).toBeGreaterThan(0);
      expect(await hasCode(anvil.url, firstPool)).toBe(true);
      expect(await nonce(anvil.url)).toBe(nonceBefore + 1);
      expect(storeParameters(store)[`/oxide/${ENV}/versions/${VERSION}/portal`]).toBeUndefined();

      proxy.allowNonceUpTo = undefined;
      const rerun = await runRehearse(['--rpc-url', proxy.url, '--store', store, '--only', '01-l1']);
      expectExit(rerun, 0);
      expect(rerun.result?.forgeOutDir).toBe(envRun.result?.forgeOutDir);
      expect(rerun.result?.outputs.pool.toLowerCase()).not.toBe(firstPool.toLowerCase());
      expect(await hasCode(anvil.url, firstPool)).toBe(true);
    } finally {
      await proxy.stop();
      anvil.child.kill();
    }
  });

  it('refuses a version deploy whose Aztec node settles on another L1 before any transaction', async () => {
    const dir = workDir();
    const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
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

      // The existing-portal path can send the FPC funder allowlist transaction; the node check precedes it too.
      const domainOwnerKey = JSON.parse(readFileSync(FIXTURE, 'utf8')).secrets[`oxide/${ENV}/domain-owner-key`] as Hex;
      const domainOwner = privateKeyToAccount(domainOwnerKey).address;
      const ownerNonceBefore = await nonce(anvil.url, domainOwner);
      const stored = JSON.parse(readFileSync(store, 'utf8'));
      stored.parameters[`/oxide/${ENV}/versions/${VERSION}/portal`] =
        stored.parameters[`/oxide/${ENV}/shared/name-registry`];
      writeFileSync(store, JSON.stringify(stored));
      const rerun = await runRehearse(['--rpc-url', anvil.url, '--store', store, '--only', '01-l1']);
      expectExit(rerun, 1);
      expect(rerun.stderr).toMatch(/Aztec node reports L1 chain id 1, but staging expects 11155111/);
      expect(await nonce(anvil.url)).toBe(nonceBefore);
      expect(await nonce(anvil.url, domainOwner)).toBe(ownerNonceBefore);
    } finally {
      anvil.child.kill();
    }
  });

  it('refuses a fork whose chain id is not the fixture chain id before any transaction', async () => {
    const dir = workDir();
    const anvil = await startAnvil(FORK_URL!, undefined, join(dir, 'anvil.log'));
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
