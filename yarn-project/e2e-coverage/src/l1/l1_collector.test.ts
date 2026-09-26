import { startAnvil } from '@aztec/ethereum/test';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { type Abi, type Hex, createWalletClient, encodeAbiParameters, http, keccak256, publicActions } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { loadConfig } from '../config.js';
import { unitReports } from '../merge/status.mjs';
import { CodeLookup, creationMetadata } from './code_lookup.js';
import { buildL1Index } from './index_builder.js';
import type { L1IndexContent } from './index_format.js';
import { L1Collector, type L1Reached } from './l1_collector.js';
import { blockNumber } from './rpc.js';

const ANVIL_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const FAR_FUTURE = () => Date.now() + 120_000;

const config = loadConfig(new URL('../../fixtures/forge-project/e2e-coverage.config.json', import.meta.url));
const index = buildL1Index(config);

function artifact(path: string): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(`${config.l1.project}/out/${path}`, 'utf8'));
  return { abi: json.abi, bytecode: json.bytecode.object };
}

function unit(id: string) {
  const found = index.units.find(u => u.id === id);
  if (!found) {
    throw new Error(`no unit ${id}`);
  }
  return found;
}

describe('L1Collector on anvil', () => {
  let rpcUrl: string;
  let stop: () => Promise<void>;
  let wallet: ReturnType<typeof makeWallet>;
  let target: Hex;
  let factory: Hex;
  let child: Hex;

  function makeWallet(url: string) {
    return createWalletClient({ account: privateKeyToAccount(ANVIL_KEY), chain: foundry, transport: http(url) }).extend(
      publicActions,
    );
  }

  async function deploy(path: string, args: unknown[] = []): Promise<{ address: Hex; status: string }> {
    const { abi, bytecode } = artifact(path);
    const hash = await wallet.deployContract({ abi, bytecode, args, gas: 5_000_000n });
    const receipt = await wallet.waitForTransactionReceipt({ hash });
    return { address: receipt.contractAddress as Hex, status: receipt.status };
  }

  async function send(address: Hex, path: string, functionName: string, args: unknown[] = []): Promise<string> {
    const { abi } = artifact(path);
    const hash = await wallet.writeContract({ address, abi, functionName, args, gas: 3_000_000n });
    return (await wallet.waitForTransactionReceipt({ hash })).status;
  }

  /**
   * Runs `actions`, then flushes a collector that starts at the block after the current head. Code deployed since
   * genesis is measured, unless `codeBlock` says otherwise.
   */
  async function collect(
    actions: () => Promise<void>,
    options: { index?: L1IndexContent; codeBlock?: number } = {},
  ): Promise<{ collector: L1Collector; hits: L1Reached }> {
    const head = await blockNumber(rpcUrl);
    const collector = new L1Collector(rpcUrl, head + 1, options.codeBlock ?? 0, 'test');
    await actions();
    const hits = await collector.flush(new CodeLookup(options.index ?? index), [], FAR_FUTURE());
    return { collector, hits };
  }

  const status = (hits: L1Reached, id: string) =>
    unitReports(index, hits.anchors, hits.entries).find(report => report.id === unit(id).id)!;

  beforeAll(async () => {
    ({ rpcUrl, stop } = await startAnvil({ port: 0, hardfork: 'osaka' }));
    wallet = makeWallet(rpcUrl);
    target = (await deploy('Target.sol/Target.json')).address;
    factory = (await deploy('Factory.sol/Factory.json')).address;
    child = (await deploy('Factory.sol/Child.json', [3n])).address;
  }, 60_000);

  afterAll(async () => {
    await stop?.();
  });

  it('maps a root call and leaves the branch it skipped unreached', async () => {
    const { collector, hits } = await collect(async () => {
      await send(target, 'Target.sol/Target.json', 'branch', [5n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [], txsTraced: 1 });
    expect(collector.meta.blocksTraced).toBe(collector.meta.toBlock - collector.meta.fromBlock + 1);
    const branch = status(hits, 'src/Target.sol:Target.branch(uint256)');
    expect(branch.status).toBe('partial');
    expect(branch.unreachedLines).toEqual([32, 33, 34]);
  }, 60_000);

  it('shows the chain-id early return as partial, the sentinel shape', async () => {
    const { hits } = await collect(async () => {
      await send(target, 'Target.sol/Target.json', 'chained', [5n]);
    });
    const lib = status(hits, 'src/Target.sol:ChainLib.onlyOnMainnet(uint256)');
    expect(lib.status).toBe('partial');
    expect(lib.unreachedLines).toEqual([15, 16]);
    expect(status(hits, 'src/Target.sol:Target.chained(uint256)').status).toBe('covered');
  }, 60_000);

  it('does not count error constructions, in single-line and multi-line form', async () => {
    const { hits } = await collect(async () => {
      await send(target, 'Target.sol/Target.json', 'guarded', [5n]);
    });
    expect(status(hits, 'src/Target.sol:Target.guarded(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Target.sol:Target.nonZero(uint256)').status).toBe('covered');
  }, 60_000);

  it('traces reverted transactions', async () => {
    const { collector, hits } = await collect(async () => {
      await send(target, 'Target.sol/Target.json', 'guarded', [0n]);
    });
    expect(collector.meta.errors).toEqual([]);
    expect(status(hits, 'src/Target.sol:Target.nonZero(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Target.sol:Target.guarded(uint256)').status).toBe('partial');
  }, 60_000);

  it('maps a root deploy and a root deploy that fails', async () => {
    const { collector, hits } = await collect(async () => {
      expect((await deploy('Factory.sol/Child.json', [4n])).status).toBe('success');
      expect((await deploy('Factory.sol/Broken.json')).status).toBe('reverted');
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [] });
    expect(status(hits, 'src/Factory.sol:Child.constructor(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Broken.constructor()').status).toBe('covered');
  }, 60_000);

  it('maps CREATE, CREATE2 and a nested revert', async () => {
    const { collector, hits } = await collect(async () => {
      await send(factory, 'Factory.sol/Factory.json', 'make', [7n]);
      await send(factory, 'Factory.sol/Factory.json', 'make2', [8n, `0x${'11'.repeat(32)}`]);
      await send(factory, 'Factory.sol/Factory.json', 'tryFail', [target, 7n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [] });
    expect(status(hits, 'src/Factory.sol:Child.constructor(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Factory.make(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Factory.make2(uint256,bytes32)').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Factory.tryFail(Target,uint256)').status).toBe('partial');
  }, 60_000);

  it('maps a nested constructor that fails', async () => {
    const { collector, hits } = await collect(async () => {
      await send(factory, 'Factory.sol/Factory.json', 'tryMake', [0n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [] });
    const constructor = status(hits, 'src/Factory.sol:Child.constructor(uint256)');
    expect(constructor.status).toBe('partial');
    expect(constructor.unreachedLines).toEqual([13]);
  }, 60_000);

  it('identifies a contract that the same transaction created and then called', async () => {
    const { collector, hits } = await collect(async () => {
      await send(factory, 'Factory.sol/Factory.json', 'makeAndBump', [4n]);
      await send(factory, 'Factory.sol/Factory.json', 'cloneAndBump', [child]);
      await send(factory, 'Factory.sol/Factory.json', 'makeNestedAndBump', [5n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [], clones: 1 });
    expect(status(hits, 'src/Factory.sol:Child.bump()').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Factory.makeAndBump(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Factory.cloneAndBump(address)').status).toBe('covered');
    expect(status(hits, 'src/Factory.sol:Factory.makeNestedAndBump(uint256)').status).toBe('covered');
  }, 60_000);

  it('does not count a function whose code the optimizer shares with a function that ran', async () => {
    const { collector, hits } = await collect(async () => {
      await send(target, 'Target.sol/Target.json', 'checkB', [
        `0x${'11'.repeat(32)}`,
        27,
        `0x${'22'.repeat(32)}`,
        `0x${'33'.repeat(32)}`,
      ]);
      await send(target, 'Target.sol/Target.json', 'tailB', [5n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [] });
    expect(status(hits, 'src/Target.sol:Target.checkB(bytes32,uint8,bytes32,bytes32)').status).toBe('covered');
    expect(status(hits, 'src/Target.sol:Target._assertKnown(address)').status).toBe('covered');
    expect(status(hits, 'src/Target.sol:Target.checkA(bytes32,uint8,bytes32,bytes32)').status).toBe('uncovered');
    expect(status(hits, 'src/Target.sol:Target.tailB(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Target.sol:Target._record(uint256)').status).toBe('covered');
    expect(status(hits, 'src/Target.sol:Target.tailA(uint256)').status).toBe('uncovered');
  }, 60_000);

  it('attributes calls through clones to the implementation', async () => {
    const childAbi = artifact('Factory.sol/Child.json').abi;
    const { collector, hits } = await collect(async () => {
      for (const [fn, args] of [
        ['clone', [child]],
        ['cloneWithArgs', [child, encodeAbiParameters([{ type: 'uint256' }], [9n])]],
      ] as const) {
        const { result } = await wallet.simulateContract({
          address: factory,
          abi: artifact('Factory.sol/Factory.json').abi,
          functionName: fn,
          args,
        });
        await send(factory, 'Factory.sol/Factory.json', fn, [...args]);
        const hash = await wallet.writeContract({ address: result as Hex, abi: childAbi, functionName: 'bump' });
        await wallet.waitForTransactionReceipt({ hash });
      }
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [], clones: 2, unknownCode: 0 });
    expect(status(hits, 'src/Factory.sol:Child.bump()').status).toBe('covered');
  }, 60_000);

  it('identifies code by what runs, after anvil_setCode', async () => {
    const etched = '0x00000000000000000000000000000000000e7c11';
    const runtime = JSON.parse(readFileSync(`${config.l1.project}/out/Target.sol/Target.json`, 'utf8')).deployedBytecode
      .object;
    await wallet.request({ method: 'anvil_setCode' as never, params: [etched, runtime] as never });
    const { collector, hits } = await collect(async () => {
      await send(etched, 'Target.sol/Target.json', 'idle', [2n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, bad: 0, errors: [] });
    expect(status(hits, 'src/Target.sol:Target.idle(uint256)').status).toBe('covered');
  }, 60_000);

  it('gives no hits to test contracts that copy production code', async () => {
    const harness = (await deploy('Harness.sol/Harness.json')).address;
    const { collector, hits } = await collect(async () => {
      await send(harness, 'Target.sol/Target.json', 'idle', [2n]);
    });
    expect(collector.meta).toMatchObject({ complete: true, errors: [], unknownCode: 0 });
    expect(status(hits, 'src/Target.sol:Target.idle(uint256)').status).toBe('uncovered');
  }, 60_000);

  it('skips transactions that call only code from before the wrap, precompiles, or accounts with no code', async () => {
    const before = await blockNumber(rpcUrl);
    const { collector } = await collect(
      async () => {
        await send(target, 'Target.sol/Target.json', 'idle', [3n]);
        const hash = await wallet.sendTransaction({ to: '0x000000000000000000000000000000000000dEaD', value: 1n });
        await wallet.waitForTransactionReceipt({ hash });
        const sha256 = await wallet.sendTransaction({ to: '0x0000000000000000000000000000000000000002', data: '0x01' });
        await wallet.waitForTransactionReceipt({ hash: sha256 });
      },
      { codeBlock: before },
    );
    expect(collector.meta).toMatchObject({ complete: true, txsSeen: 3, txsTraced: 0 });
    const fresh = await collect(
      async () => {
        await deploy('Factory.sol/Child.json', [5n]);
      },
      { codeBlock: await blockNumber(rpcUrl) },
    );
    expect(fresh.collector.meta).toMatchObject({ txsSeen: 1, txsTraced: 1 });
  }, 60_000);

  it('fails on a create that matches no artifact', async () => {
    const withoutChild: L1IndexContent = {
      ...index,
      codes: index.codes.filter(c => !c.artifact.endsWith(':Child')),
    };
    const { collector } = await collect(
      async () => {
        await send(factory, 'Factory.sol/Factory.json', 'make', [5n]);
      },
      { index: withoutChild },
    );
    expect(collector.meta.errors).toEqual([expect.stringMatching(/^unmatched create at 0x[0-9a-f]{40}: code hash 0x/)]);
  }, 60_000);

  it('accepts a listed external create, whatever its constructor arguments', async () => {
    const { bytecode } = artifact('Factory.sol/Child.json');
    const withoutChild: L1IndexContent = { ...index, codes: index.codes.filter(c => !c.artifact.endsWith(':Child')) };
    const collector = new L1Collector(rpcUrl, (await blockNumber(rpcUrl)) + 1, 0, 'test');
    await deploy('Factory.sol/Child.json', [11n]);
    await deploy('Factory.sol/Child.json', [12n]);
    const external = [{ codeHash: keccak256(bytecode), reason: 'test' }];
    await collector.flush(new CodeLookup(withoutChild), external, FAR_FUTURE());
    expect(collector.meta.errors).toEqual([]);
  }, 60_000);

  it('accepts a create of code from an external project, from a contract or a transaction', async () => {
    const { bytecode } = artifact('Factory.sol/Child.json');
    const external: L1IndexContent = {
      ...index,
      codes: index.codes.filter(c => !c.artifact.endsWith(':Child')),
      externalTails: [creationMetadata(bytecode)!],
    };
    const { collector } = await collect(
      async () => {
        await send(factory, 'Factory.sol/Factory.json', 'make', [7n]);
        await deploy('Factory.sol/Child.json', [13n]);
      },
      { index: external },
    );
    expect(collector.meta.errors).toEqual([]);
  }, 60_000);

  it('fails when a created contract runs code that its artifact does not match', async () => {
    const renamedRuntime: L1IndexContent = {
      ...index,
      codes: index.codes.map(c => (c.artifact.endsWith(':Child') ? { ...c, runtimeTail: '0xdead' } : c)),
    };
    const childAbi = artifact('Factory.sol/Child.json').abi;
    const { collector } = await collect(
      async () => {
        const { result } = await wallet.simulateContract({
          address: factory,
          abi: artifact('Factory.sol/Factory.json').abi,
          functionName: 'make',
          args: [6n],
        });
        await send(factory, 'Factory.sol/Factory.json', 'make', [6n]);
        const hash = await wallet.writeContract({ address: result as Hex, abi: childAbi, functionName: 'bump' });
        await wallet.waitForTransactionReceipt({ hash });
      },
      { index: renamedRuntime },
    );
    expect(collector.meta.errors).toEqual([expect.stringMatching(/^attribution loss: 0x[0-9a-f]{40} was created as/)]);
  }, 60_000);

  it('marks the collector incomplete when the budget runs out', async () => {
    const collector = new L1Collector(rpcUrl, (await blockNumber(rpcUrl)) + 1, 0, 'test');
    await send(target, 'Target.sol/Target.json', 'idle', [4n]);
    await collector.flush(new CodeLookup(index), [], Date.now() - 1);
    expect(collector.meta.complete).toBe(false);
    expect(collector.meta.errors).toEqual([expect.stringMatching(/flush budget is used up/)]);
  }, 60_000);
});
