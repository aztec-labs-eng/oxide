import { EthAddress } from '@aztec/foundation/eth-address';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type DeploymentReceiptPaths, readDeploymentReceipts } from './deployment_receipts.js';

const hash = 'a'.repeat(64);
const chain = {
  l1ChainId: 11155111,
  l1GenesisHash: '0x' + '99'.padStart(64, '0'),
  rollupVersion: '1821665230',
  rollup: '0x' + 'aa'.padStart(40, '0'),
};
const anchor = 'c'.repeat(64);
const bridge = {
  kind: 'bridge',
  id: 'brg-006',
  environment: 'dev',
  stage: 'verified',
  anchorSha256: anchor,
  ...chain,
  portal: '0x1111111111111111111111111111111111111111',
  token: '0x' + '22'.padStart(64, '0'),
  proverSubsidy: '0x3333333333333333333333333333333333333333',
  withdrawalSubsidy: '0x4444444444444444444444444444444444444444',
  plainWithdrawalExecutor: '0x5555555555555555555555555555555555555555',
  fpcFunder: '0x6666666666666666666666666666666666666666',
};
const channel = {
  kind: 'channel',
  id: 'chn-001',
  environment: 'dev',
  stage: 'verified',
  ...chain,
  executor: { address: '0x7777777777777777777777777777777777777777' },
  broadcaster: { address: '0x' + '88'.padStart(64, '0') },
};

describe('readDeploymentReceipts', () => {
  let directory: string;
  let paths: DeploymentReceiptPaths;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'relayer-receipts-'));
    paths = {
      bridge: path.join(directory, 'bridge.json'),
      channel: path.join(directory, 'channel.json'),
      fleet: path.join(directory, 'fleet.json'),
    };
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function write(values: { bridge?: Record<string, unknown>; channel?: object; fleetBridge?: object } = {}) {
    const bridgeValue = values.bridge ?? bridge;
    const bridgeBytes = JSON.stringify(bridgeValue);
    const bridgeSha256 = createHash('sha256').update(bridgeBytes).digest('hex');
    const fleet = {
      kind: 'fleet',
      stage: 'ready',
      requires: {
        bridge: {
          kind: 'bridge',
          id: bridgeValue.id,
          anchorSha256: bridgeValue.anchorSha256,
          pin: 'identity',
          ref: { path: `oxide-poc/dev/deployments/bridge/${String(bridgeValue.id)}/${bridgeSha256}.json`, sha256: bridgeSha256 },
          ...values.fleetBridge,
        },
      },
      readiness: { ready: true },
      // eslint-disable-next-line camelcase
      outputs: { services: { router_url: 'https://router.dev.example' } },
    };
    await writeFile(paths.bridge, bridgeBytes);
    await writeFile(paths.channel, JSON.stringify(values.channel ?? channel));
    await writeFile(paths.fleet, JSON.stringify(fleet));
  }

  it('takes the public config from linked bridge, channel, and fleet receipts', async () => {
    await write();

    const deployment = await readDeploymentReceipts(paths);

    expect(deployment.label).toBe('brg-006');
    const config = deployment.publicConfig;
    expect(config.portal.toString()).toBe(bridge.portal);
    expect(config.l2Token.toString()).toBe(bridge.token);
    expect(config.rollupVersion).toBe(1821665230n);
    expect(config.enclaveUrl).toBe('https://router.dev.example/rpc');
    expect(config.broadcaster.toString()).toBe(channel.broadcaster.address);
    expect(config.operationExecutor.toString()).toBe(channel.executor.address);
    expect(config.plainWithdrawalExecutor.toString()).toBe(bridge.plainWithdrawalExecutor);
    expect(config.fpcFunder.toString()).toBe(bridge.fpcFunder);
  });

  it('uses the zero address when the bridge receipt has no withdrawal subsidy', async () => {
    await write({ bridge: { ...bridge, withdrawalSubsidy: null } });

    const deployment = await readDeploymentReceipts(paths);

    expect(deployment.publicConfig.withdrawalSubsidy.equals(EthAddress.ZERO)).toBe(true);
  });

  it('serves one channel to every bridge on its chain', async () => {
    for (const id of ['brg-006', 'brg-007']) {
      await write({ bridge: { ...bridge, id } });
      await expect(readDeploymentReceipts(paths)).resolves.toMatchObject({ label: id });
    }
  });

  it('rejects a channel receipt on another chain or environment', async () => {
    await write({ channel: { ...channel, rollupVersion: '1' } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/channel receipt is on another chain/);

    await write({ channel: { ...channel, rollup: '0x' + 'bb'.padStart(40, '0') } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/channel receipt is on another chain/);

    await write({ channel: { ...channel, environment: 'staging' } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/channel receipt belongs to another environment/);
  });

  it('accepts a fleet on an earlier bridge revision of the same bridge', async () => {
    const earlier = 'b'.repeat(64);
    await write({ fleetBridge: { ref: { path: `oxide-poc/dev/deployments/bridge/brg-006/${earlier}.json`, sha256: earlier } } });

    await expect(readDeploymentReceipts(paths)).resolves.toMatchObject({ label: 'brg-006' });
  });

  it('rejects a fleet receipt published for another bridge', async () => {
    await write({ fleetBridge: { id: 'brg-005' } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/fleet receipt was published for another bridge/);

    await write({ fleetBridge: { anchorSha256: hash } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/fleet receipt was published for another bridge/);
  });

  it('rejects a receipt that is not a bridge receipt', async () => {
    await write({ bridge: { ...bridge, stage: 'draft' } });

    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/bridge receipt has the wrong stage/);
  });

  it('rejects a bridge receipt without the plain withdrawal executor', async () => {
    const { plainWithdrawalExecutor: _omitted, ...older } = bridge;
    await write({ bridge: older });

    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/bridge plainWithdrawalExecutor missing/);
  });
});
