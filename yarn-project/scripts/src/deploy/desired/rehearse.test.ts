import { RegistryAbi } from '@aztec-foundation/l1-artifacts';

import {
  DepositSubsidyAbi,
  NameRegistryAbi,
  PlainWithdrawalExecutorAbi,
  ProverSubsidyAbi,
  WithdrawalSubsidyAbi,
} from '@oxide/l1-contracts';

import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { type ChildProcess, spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Address, type PublicClient, createPublicClient, createWalletClient, http, parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

import type { DesiredContext } from './context.js';
import { ResolvedSecret } from './secrets.js';
import { type DesiredEnvironment, DesiredEnvironmentSchema, type SecretRef } from './spec.js';

/**
 * Rehearses the desired L1 graph of `deployments/staging.json` on a fork of Sepolia. It applies the environment
 * contracts and one label's tuple against the real token, price feed, attestation contracts, Aztec registry and rollup,
 * next to the contracts the live staging deploy already put on Sepolia.
 *
 * The suite runs when `OXIDE_FORK_URL` names a Sepolia RPC and `aztec-anvil` is on PATH. Each run uses a new
 * environment generation and a new label, so the contracts it predicts are new on the fork. The environment-scoped
 * tuple nodes use salts without the label, so the fork already holds some of them, and the graph must reuse them.
 *
 * The Aztec node and the L2 token are the only stubs, because the fork has no L2.
 */
const ANVIL = 'aztec-anvil';
// Stands in for a staged enclave artifact. The label's TeeRegistry accepts only this measurement.
const ENCLAVE_PCR0 = 'ab'.repeat(48);
const FORK_URL = process.env.OXIDE_FORK_URL;
const describeFork = FORK_URL ? describe : describe.skip;

const nodeInfo = { l1ChainId: 0 };
jest.unstable_mockModule('@oxide/oxide-lib/aztec_node_client.js', () => ({
  createNodeClient: () => ({ getNodeInfo: () => Promise.resolve(nodeInfo) }),
}));
const { applyResources } = await import('./apply.js');
const { predictEnvironment } = await import('./environment_contracts.js');
const { digest, savePlan } = await import('./plan.js');
const { resolveChainResources } = await import('./resolve.js');
const { l2TokenResourceId } = await import('./l2_tuple.js');

const deployer = privateKeyToAccount(generatePrivateKey());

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

async function startFork(): Promise<{ url: string; child: ChildProcess }> {
  const port = await freePort();
  const log = openSync(join(tmpdir(), `oxide-rehearsal-anvil-${port}.log`), 'a');
  const child = spawn(ANVIL, ['--fork-url', FORK_URL!, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', log, log],
  });
  // The child holds its own copy of the descriptor.
  closeSync(log);
  const url = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ transport: http(url) });
  const deadline = Date.now() + 120_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`${ANVIL} exited with ${child.exitCode} before it served requests.`);
    }
    try {
      await client.getChainId();
      return { url, child };
    } catch {
      if (Date.now() > deadline) {
        child.kill();
        throw new Error(`${ANVIL} did not answer on ${url} within 120 s.`);
      }
      await new Promise(r => setTimeout(r, 500));
    }
  }
}

/** The staging spec with managed contracts, one managed label, a new generation and the fork's deployer. */
function rehearsalSpec(): { spec: DesiredEnvironment; label: string } {
  const input = JSON.parse(readFileSync(new URL('../../../../../deployments/staging.json', import.meta.url), 'utf8'));
  const run = Date.now().toString(36);
  const label = `r${run}`;
  // The live staging contracts belong to the staging deployer, so the rehearsal deploys a new managed generation.
  const { existing: _existing, transitions: _transitions, ...contracts } = input.contracts;
  const spec = DesiredEnvironmentSchema.parse({
    ...input,
    l1: { ...input.l1, deployer: { ...input.l1.deployer, address: deployer.address.toLowerCase() } },
    contracts: { ...contracts, mode: 'managed', generation: `rehearsal-${run}` },
    labels: { [label]: { ...input.labels[input.activeLabel], owner: deployer.address.toLowerCase() } },
    activeLabel: label,
  });
  return { spec, label };
}

function context(spec: DesiredEnvironment, url: string, client: PublicClient): DesiredContext {
  const wallet = createWalletClient({ account: deployer, chain: sepolia, transport: http(url) });
  return {
    spec,
    contracts: predictEnvironment(spec).contracts,
    pendingOperations: new Set(),
    publicError: (error: unknown) => Promise.resolve(error as Error),
    secret: (ref: SecretRef) =>
      Promise.resolve(
        new ResolvedSecret({ service: ref.service, name: ref.name, version: 'fork' }, `0x${'05'.repeat(31)}`),
      ),
    signer: () =>
      Promise.resolve({
        identity: { address: deployer.address.toLowerCase(), key: { service: 'ssm', name: 'fork', version: 'fork' } },
        wallet,
        account: deployer,
      }),
    client,
    rpc: new ResolvedSecret({ service: 'secrets-manager', name: 'fork-rpc', version: 'fork' }, url),
  } as unknown as DesiredContext;
}

describeFork('desired L1 graph on a Sepolia fork', () => {
  jest.setTimeout(15 * 60_000);

  // A running fork stops Jest from exiting. Kill it after each test, also when setup fails or the test times out.
  let fork: { url: string; child: ChildProcess } | undefined;
  afterEach(() => {
    fork?.child.kill();
    fork = undefined;
  });

  async function rehearse() {
    fork = await startFork();
    const client = createPublicClient({ chain: sepolia, transport: http(fork.url) }) as PublicClient;
    await client.request({
      method: 'anvil_setBalance' as never,
      params: [deployer.address, `0x${parseEther('100').toString(16)}`] as never,
    });
    const { spec, label } = rehearsalSpec();
    const config = spec.labels[label];
    if (config.mode !== 'managed') {
      throw new Error('Expected a managed label.');
    }
    const registry = spec.l1.aztecRegistry.address as Address;
    const rollup = await client.readContract({
      address: registry,
      abi: RegistryAbi,
      functionName: 'getRollup',
      args: [BigInt(config.rollupVersion)],
    });
    Object.assign(nodeInfo, {
      l1ChainId: Number(spec.l1.chainId),
      rollupVersion: Number(config.rollupVersion),
      l1ContractAddresses: { registryAddress: registry, rollupAddress: rollup },
    });
    const ctx = context(spec, fork.url, client);
    const identity = {
      environment: spec.environment,
      desiredDigest: digest(spec),
      implementationDigest: digest('fork'),
    };
    const graph = async () => {
      const chain = await resolveChainResources(ctx, ENCLAVE_PCR0);
      for (const [version, resolved] of chain.labels) {
        for (const token of resolved.tokens) {
          chain.resources.add({
            declaration: {
              id: l2TokenResourceId(version, token.name),
              kind: 'external',
              operation: 'read',
              dependencies: [],
              inputs: null,
            },
            observe: () => ({ state: 'stub', complete: true, delta: null }),
          });
        }
      }
      return chain;
    };
    const apply = async (resources: Awaited<ReturnType<typeof graph>>['resources']) => {
      const plan = savePlan({ ...identity, targets: [], nodes: await resources.observe() });
      await applyResources(plan, resources, identity, () => {});
    };
    const nonce = () => client.getTransactionCount({ address: deployer.address });
    return { client, spec, label, ctx, graph, apply, nonce };
  }

  test('deploys the environment and a label tuple, binds them, and a second apply sends nothing', async () => {
    const { client, label, ctx, graph, apply, nonce } = await rehearse();
    const first = await graph();
    await apply(first.resources);

    const second = await graph();
    for (const node of await second.resources.observe()) {
      expect(`${node.resource.id}:${node.baseline.complete}:${node.baseline.blocked ?? ''}`).toBe(
        `${node.resource.id}:true:`,
      );
    }
    const before = await nonce();
    await apply(second.resources);
    expect(await nonce()).toBe(before);

    const t = second.labels.get(label)!.predicted.addresses;
    const read = (address: Address, abi: unknown, functionName: string) =>
      client.readContract({ address, abi, functionName } as never).then(v => String(v).toLowerCase());
    expect(await read(t.plainWithdrawalExecutor, PlainWithdrawalExecutorAbi, 'PORTAL')).toBe(t.portal.toLowerCase());
    expect(await read(t.withdrawalSubsidy, WithdrawalSubsidyAbi, 'EXECUTOR')).toBe(
      t.plainWithdrawalExecutor.toLowerCase(),
    );
    expect(await read(t.depositSubsidy, DepositSubsidyAbi, 'PORTAL')).toBe(t.portal.toLowerCase());
    expect(await read(t.proverSubsidy, ProverSubsidyAbi, 'PORTAL')).toBe(t.portal.toLowerCase());
    const nameRegistry = ctx.contracts.nameRegistry.address as Address;
    for (const pointer of ['accountMetadataRegistry', 'resolver', 'registrationController'] as const) {
      const expected = {
        resolver: ctx.contracts.sipaResolver,
        accountMetadataRegistry: ctx.contracts.accountMetadataRegistry,
        registrationController: ctx.contracts.registrationController,
      }[pointer];
      expect(`${pointer}=${await read(nameRegistry, NameRegistryAbi, pointer)}`).toBe(
        `${pointer}=${expected.address.toLowerCase()}`,
      );
    }
  });

  test('completes a tuple whose apply stopped partway, and deploys nothing twice', async () => {
    const { label, graph, apply, nonce } = await rehearse();
    const first = await graph();
    const stop = first.ids.get(label)!.tokens.get(first.labels.get(label)!.primary.name)!.contracts.withdrawalSubsidy;
    first.resources.byId.get(stop)!.apply = () => Promise.reject(new Error('rehearsal: injected failure'));
    await expect(apply(first.resources)).rejects.toThrow('rehearsal: injected failure');

    const rerun = await graph();
    const pending = (await rerun.resources.observe()).filter(
      node => !node.baseline.complete && node.resource.operation !== 'read',
    );
    expect(pending.map(node => node.resource.id)).toContain(stop);
    await apply(rerun.resources);

    const done = await graph();
    expect((await done.resources.observe()).filter(node => !node.baseline.complete)).toEqual([]);
    const before = await nonce();
    await apply(done.resources);
    expect(await nonce()).toBe(before);
  });

  test('refuses an Aztec node on another L1 before any transaction', async () => {
    const { graph, nonce } = await rehearse();
    nodeInfo.l1ChainId = 1;
    const before = await nonce();
    await expect(graph()).rejects.toThrow(/the Aztec node, registry and desired network disagree/);
    expect(await nonce()).toBe(before);
  });
});
