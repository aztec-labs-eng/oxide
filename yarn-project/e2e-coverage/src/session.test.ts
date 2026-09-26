import { EthCheatCodes, startAnvil } from '@aztec/ethereum/test';
import { DateProvider } from '@aztec/foundation/timer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Abi, type Hex, createWalletClient, http, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { loadConfig } from './config.js';
import { type CoverageHook, RUN_FINISH_HOOK, TEARDOWN_HOOK } from './hooks.js';
import { withE2ECoverage } from './jest_environment.js';
import { writeL1Index } from './l1/index_builder.js';
import type { L1Hits, L1Meta } from './l1/index_format.js';
import { configureE2ECoverage } from './session.js';
import { wrapAnvil } from './wrap_anvil.js';

const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const project = fileURLToPath(new URL('../fixtures/forge-project', import.meta.url));
const hooks = globalThis as unknown as Record<symbol, CoverageHook | undefined>;

function artifact(path: string): { abi: Abi; bytecode: Hex; runtime: Hex } {
  const json = JSON.parse(readFileSync(join(project, 'out', path), 'utf8'));
  return { abi: json.abi, bytecode: json.bytecode.object, runtime: json.deployedBytecode.object };
}

async function isUp(rpcUrl: string): Promise<boolean> {
  try {
    await fetch(rpcUrl, { method: 'POST', body: '{}' });
    return true;
  } catch {
    return false;
  }
}

describe('coverage session', () => {
  let dir: string;
  let configPath: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'e2e-coverage-'));
    configPath = join(dir, 'config.json');
    const fixture = JSON.parse(readFileSync(join(project, 'e2e-coverage.config.json'), 'utf8'));
    writeFileSync(
      configPath,
      JSON.stringify({ ...fixture, root: project, l1: { ...fixture.l1, index: join(dir, 'l1-index.json') } }),
    );
    writeL1Index(loadConfig(configPath));
  });

  afterAll(() => {
    delete process.env.E2E_COVERAGE_DIR;
  });

  it('does nothing when E2E_COVERAGE_DIR is not set', async () => {
    delete process.env.E2E_COVERAGE_DIR;
    configureE2ECoverage(configPath);
    const anvil = { stop: () => Promise.resolve() };
    const stop = anvil.stop;
    await wrapAnvil(anvil, 'http://127.0.0.1:1');
    expect(anvil.stop).toBe(stop);
    expect(hooks[RUN_FINISH_HOOK]).toBeUndefined();
  });

  it('defers the anvil stop, then traces and writes the shard files on run_finish', async () => {
    const shard = join(dir, 'shard');
    process.env.E2E_COVERAGE_DIR = shard;
    configureE2ECoverage(configPath);
    const { anvil, rpcUrl } = await startAnvil({ port: 0, hardfork: 'osaka' });
    await wrapAnvil(anvil, rpcUrl);
    const initial = JSON.parse(readFileSync(join(shard, 'l1-meta.json'), 'utf8')) as L1Meta;
    expect(initial.collectors).toEqual([expect.objectContaining({ complete: false })]);

    const wallet = createWalletClient({
      account: privateKeyToAccount(ANVIL_KEY),
      chain: foundry,
      transport: http(rpcUrl),
    }).extend(publicActions);
    const { abi, bytecode } = artifact('Target.sol/Target.json');
    const deployed = await wallet.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi, bytecode }) });
    const hash = await wallet.writeContract({
      address: deployed.contractAddress!,
      abi,
      functionName: 'idle',
      args: [1n],
    });
    await wallet.waitForTransactionReceipt({ hash });
    await new EthCheatCodes([rpcUrl], new DateProvider()).mineEmptyBlock();

    await anvil.stop();
    expect(await isUp(rpcUrl)).toBe(true);

    await hooks[RUN_FINISH_HOOK]!();
    expect(await isUp(rpcUrl)).toBe(false);
    const meta = JSON.parse(readFileSync(join(shard, 'l1-meta.json'), 'utf8')) as L1Meta;
    expect(meta.collectors).toEqual([expect.objectContaining({ complete: true, bad: 0, errors: [], txsTraced: 2 })]);
    const hits = JSON.parse(readFileSync(join(shard, 'l1-hits.json'), 'utf8')) as L1Hits;
    const index = JSON.parse(readFileSync(join(dir, 'l1-index.json'), 'utf8'));
    expect(hits.indexHash).toBe(index.hash);
    const idle = index.units.find((u: { id: string }) => u.id === 'src/Target.sol:Target.idle(uint256)');
    expect(hits.anchors).toEqual(expect.arrayContaining(idle.anchors));
  }, 120_000);

  it('marks the collector not valid when a cheat code reorgs L1', async () => {
    const shard = join(dir, 'reorg');
    process.env.E2E_COVERAGE_DIR = shard;
    configureE2ECoverage(configPath);
    const { anvil, rpcUrl } = await startAnvil({ port: 0 });
    await wrapAnvil(anvil, rpcUrl);
    const cheats = new EthCheatCodes([`${rpcUrl}/`], new DateProvider());
    await cheats.mine(2);
    await cheats.reorg(1);
    await hooks[RUN_FINISH_HOOK]!();
    const meta = JSON.parse(readFileSync(join(shard, 'l1-meta.json'), 'utf8')) as L1Meta;
    expect(meta.collectors[0].errors).toEqual(['L1 reorg (EthCheatCodes.reorg) is not supported']);
  }, 120_000);

  it('stops a deferred anvil on teardown when run_finish never ran', async () => {
    process.env.E2E_COVERAGE_DIR = join(dir, 'teardown');
    configureE2ECoverage(configPath);
    const { anvil, rpcUrl } = await startAnvil({ port: 0 });
    await wrapAnvil(anvil, rpcUrl);
    await anvil.stop();
    expect(await isUp(rpcUrl)).toBe(true);
    await hooks[TEARDOWN_HOOK]!();
    expect(await isUp(rpcUrl)).toBe(false);
  }, 120_000);
});

describe('withE2ECoverage', () => {
  it('runs the coverage hooks after the base handler and before the base teardown', async () => {
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    const calls: string[] = [];
    class Base {
      global: Record<symbol, CoverageHook> = {};
      handleTestEvent(event: { name: string }) {
        calls.push(`base:${event.name}`);
        return Promise.resolve();
      }
      teardown() {
        calls.push('base:teardown');
        return Promise.resolve();
      }
    }
    const env = new (withE2ECoverage(Base))();
    env.global[RUN_FINISH_HOOK] = () => Promise.resolve(void calls.push('run-finish'));
    env.global[TEARDOWN_HOOK] = () => Promise.reject(new Error('stop failed'));
    await env.handleTestEvent({ name: 'test_done' });
    await env.handleTestEvent({ name: 'run_finish' });
    await env.teardown();
    expect(calls).toEqual(['base:test_done', 'base:run_finish', 'run-finish', 'base:teardown']);
    expect(logged).toHaveBeenCalledWith('e2e-coverage:', new Error('stop failed'));
    logged.mockRestore();
  });
});
