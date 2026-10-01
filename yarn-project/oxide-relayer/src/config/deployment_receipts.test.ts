import { EthAddress } from '@aztec/foundation/eth-address';

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { type DeploymentReceiptPaths, readDeploymentReceipts } from './deployment_receipts.js';

const hash = 'a'.repeat(64);
const target = { path: `oxide-poc/dev/deployments/targets/brg-dev-cust-006/${hash}.json`, sha256: hash };
const core = {
  schemaVersion: 4,
  stage: 'core',
  bridgeId: 'brg-dev-cust-006',
  target,
  portal: '0x1111111111111111111111111111111111111111',
  token: '0x' + '22'.padStart(64, '0'),
  rollupVersion: '1821665230',
  proverSubsidy: '0x3333333333333333333333333333333333333333',
  withdrawalSubsidy: '0x4444444444444444444444444444444444444444',
  plainWithdrawalExecutor: '0x5555555555555555555555555555555555555555',
  fpcFunder: '0x6666666666666666666666666666666666666666',
};
const operations = {
  stage: 'verified',
  bridgeId: 'brg-dev-cust-006',
  target,
  executor: { address: '0x7777777777777777777777777777777777777777' },
  broadcaster: { address: '0x' + '88'.padStart(64, '0') },
};

describe('readDeploymentReceipts', () => {
  let directory: string;
  let paths: DeploymentReceiptPaths;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'relayer-receipts-'));
    paths = {
      core: path.join(directory, 'core.json'),
      operations: path.join(directory, 'operations.json'),
      fleet: path.join(directory, 'fleet.json'),
    };
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  async function write(values: { core?: object; operations?: object; fleetCore?: object } = {}) {
    const coreBytes = JSON.stringify(values.core ?? core);
    const coreSha256 = createHash('sha256').update(coreBytes).digest('hex');
    const fleet = {
      core: values.fleetCore ?? {
        path: `oxide-poc/dev/deployments/bridge/brg-dev-cust-006/${coreSha256}.json`,
        sha256: coreSha256,
      },
      readiness: { ready: true },
      // eslint-disable-next-line camelcase
      outputs: { services: { router_url: 'https://router.dev.example' } },
    };
    await writeFile(paths.core, coreBytes);
    await writeFile(paths.operations, JSON.stringify(values.operations ?? operations));
    await writeFile(paths.fleet, JSON.stringify(fleet));
  }

  it('takes the public config from linked core, operations, and fleet receipts', async () => {
    await write();

    const deployment = await readDeploymentReceipts(paths);

    expect(deployment.label).toBe('brg-dev-cust-006');
    const config = deployment.publicConfig;
    expect(config.portal.toString()).toBe(core.portal);
    expect(config.l2Token.toString()).toBe(core.token);
    expect(config.rollupVersion).toBe(1821665230n);
    expect(config.enclaveUrl).toBe('https://router.dev.example/rpc');
    expect(config.broadcaster.toString()).toBe(operations.broadcaster.address);
    expect(config.operationExecutor.toString()).toBe(operations.executor.address);
    expect(config.plainWithdrawalExecutor.toString()).toBe(core.plainWithdrawalExecutor);
    expect(config.fpcFunder.toString()).toBe(core.fpcFunder);
  });

  it('uses the zero address when the core receipt has no withdrawal subsidy', async () => {
    await write({ core: { ...core, withdrawalSubsidy: null } });

    const deployment = await readDeploymentReceipts(paths);

    expect(deployment.publicConfig.withdrawalSubsidy.equals(EthAddress.ZERO)).toBe(true);
  });

  it('rejects an operations receipt for another bridge', async () => {
    await write({ operations: { ...operations, bridgeId: 'brg-dev-cust-005' } });

    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/operations receipt belongs to another bridge/);
  });

  it('accepts a fleet on an earlier core revision of the same bridge', async () => {
    const earlier = 'b'.repeat(64);
    await write({ fleetCore: { path: `oxide-poc/dev/deployments/bridge/brg-dev-cust-006/${earlier}.json`, sha256: earlier } });

    await expect(readDeploymentReceipts(paths)).resolves.toMatchObject({ label: 'brg-dev-cust-006' });
  });

  it('rejects a fleet receipt published for another bridge', async () => {
    const other = 'b'.repeat(64);
    await write({ fleetCore: { path: `oxide-poc/dev/deployments/bridge/brg-dev-cust-005/${other}.json`, sha256: other } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/fleet receipt was published for another bridge/);

    await write({ fleetCore: { path: `oxide-poc/dev/deployments/bridge/brg-dev-cust-006/${other}.json`, sha256: hash } });
    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/fleet receipt was published for another bridge/);
  });

  it('rejects a core receipt from before core revisions', async () => {
    await write({ core: { ...core, schemaVersion: 3 } });

    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/not a schema 4 core receipt/);
  });

  it('rejects a core receipt without the plain withdrawal executor', async () => {
    const { plainWithdrawalExecutor: _omitted, ...older } = core;
    await write({ core: older });

    await expect(readDeploymentReceipts(paths)).rejects.toThrow(/core plainWithdrawalExecutor missing/);
  });
});
