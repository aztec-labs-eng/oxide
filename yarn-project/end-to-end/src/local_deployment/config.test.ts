import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { LOCAL_SEEDS_ROOT, ROOT, assertFork } from './config.js';
import { loadLocalSeeds } from './seeds.js';

const temporary: string[] = [];
function seedCopy() {
  mkdirSync(LOCAL_SEEDS_ROOT, { recursive: true });
  const directory = mkdtempSync(path.join(LOCAL_SEEDS_ROOT, 'test-'));
  temporary.push(directory);
  cpSync(path.join(ROOT, 'environments/deployments/seeds/v6-prod'), directory, { recursive: true });
  return directory;
}

afterEach(() => {
  jest.restoreAllMocks();
  temporary.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
});

describe('local deployment inputs', () => {
  it('uses a local seed snapshot without changing production or rereading later edits', async () => {
    const directory = seedCopy();
    const file = path.join(directory, 'bridges/brg-dai-v6.json');
    const source = path.join(ROOT, 'environments/deployments/seeds/v6-prod/bridges/brg-dai-v6.json');
    const original = readFileSync(source, 'utf8');
    const document = JSON.parse(original);
    document.deployment.withdrawalFee = '123';
    writeFileSync(file, JSON.stringify(document));
    const seeds = await loadLocalSeeds(directory);
    expect(seeds.bridges.dai.seed.deployment.withdrawalFee).toBe('123');
    expect(seeds.features).toHaveProperty('fea-swap-v6');
    document.deployment.withdrawalFee = '456';
    writeFileSync(file, JSON.stringify(document));
    expect(seeds.bridges.dai.seed.deployment.withdrawalFee).toBe('123');
    expect(readFileSync(source, 'utf8')).toBe(original);
  });

  it('rejects production directories and symlink escapes before RPC access', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(loadLocalSeeds(path.join(ROOT, 'environments/deployments/seeds/v6-prod'))).rejects.toThrow(
      /local seed/,
    );
    const link = path.join(seedCopy(), 'linked');
    symlinkSync(path.join(ROOT, 'environments/deployments/seeds/v6-prod'), link);
    await expect(loadLocalSeeds(link)).rejects.toThrow(/local seed/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a feature whose bridge is absent before RPC access', async () => {
    const directory = seedCopy();
    const file = path.join(directory, 'features/fea-sky-v6.json');
    const feature = JSON.parse(readFileSync(file, 'utf8'));
    feature.bridges.sUsds = 'absent';
    writeFileSync(file, JSON.stringify(feature));
    const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(loadLocalSeeds(directory)).rejects.toThrow(/absent/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requires mainnet chain ID even when the node is Anvil', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const method = JSON.parse(init!.body as string).method;
      return Promise.resolve(
        new Response(JSON.stringify({ result: method === 'web3_clientVersion' ? 'anvil/v1.7.1' : '0x7a69' })),
      );
    });
    await expect(assertFork()).rejects.toThrow(/chain ID 1/);
  });

  it('rejects a mainnet RPC that is not Anvil', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const method = JSON.parse(init!.body as string).method;
      return Promise.resolve(
        new Response(JSON.stringify({ result: method === 'web3_clientVersion' ? 'Geth/v1' : '0x1' })),
      );
    });
    await expect(assertFork()).rejects.toThrow(/Anvil/);
  });

  it('accepts the local Anvil mainnet fork', async () => {
    jest.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      const method = JSON.parse(init!.body as string).method;
      return Promise.resolve(
        new Response(JSON.stringify({ result: method === 'web3_clientVersion' ? 'anvil/v1.7.1' : '0x1' })),
      );
    });
    await expect(assertFork()).resolves.toBeUndefined();
  });
});
