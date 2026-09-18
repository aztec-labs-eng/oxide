import { EthAddress } from '@aztec/foundation/eth-address';
import { createLogger } from '@aztec/foundation/log';

import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { type ResolvedManifestDeployment, resolveDeploymentEnvManifest } from './deployment_env_manifest.js';
import { DeploymentManifestRefresher, MANIFEST_REFRESH_INTERVAL_MS } from './deployment_manifest_refresher.js';

function entry(id: number, overrides: Record<string, unknown> = {}) {
  return {
    label: `v${id}`,
    portal: `0x${id.toString(16).padStart(40, '0')}`,
    deployedAt: `2026-09-${id.toString().padStart(2, '0')}T00:00:00Z`,
    withdrawalProtocol: 'l1-operation',
    rollupVersion: '4',
    l2Token: '0x' + '11'.repeat(32),
    l2SipaBroadcaster: '0x' + '22'.repeat(32),
    enclaveUrl: 'https://enclave.example/rpc',
    withdrawalSubsidyManager: '0x' + '01'.repeat(20),
    operationExecutor: '0x' + '02'.repeat(20),
    fpcFunder: '0x' + '03'.repeat(20),
    ...overrides,
  };
}

async function setup(operations = true) {
  let entries = [entry(2), entry(1)];
  const fetchImpl = jest.fn<typeof fetch>(() =>
    Promise.resolve(new Response(JSON.stringify({ schemaVersion: '4', deployments: entries }))),
  );
  const initial = await resolveDeploymentEnvManifest({
    deploymentEnvManifestUrl: 'https://manifest.example/prod.v4.json',
    portal: EthAddress.fromString(entry(2).portal),
    fetch: fetchImpl,
  });
  const discover = jest.fn<(deployment: ResolvedManifestDeployment) => void>();
  const promote = jest.fn<(deployment: ResolvedManifestDeployment) => Promise<void>>().mockResolvedValue(undefined);
  const logger = createLogger('test:manifest');
  const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
  const refresher = new DeploymentManifestRefresher({
    deploymentEnvManifestUrl: 'https://manifest.example/prod.v4.json',
    initial,
    discover: operations ? discover : undefined,
    promote,
    fetch: fetchImpl,
    logger,
  });
  return { refresher, fetchImpl, discover, promote, warn, publish: (...next: typeof entries) => (entries = next) };
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('DeploymentManifestRefresher', () => {
  it('discovers compatible portals once and promotes by deployment time, not label or entry order', async () => {
    const { refresher, publish, discover, promote } = await setup();
    publish(
      entry(4, { label: 'a-new' }),
      entry(2),
      entry(3, { label: 'z-old' }),
      entry(1),
      entry(5, { rollupVersion: '5' }),
      entry(6, { withdrawalProtocol: 'legacy' }),
      entry(7, { withdrawalProtocol: undefined }),
    );
    await refresher.runOnce();
    await refresher.runOnce();
    expect(discover.mock.calls.map(([d]) => d.label)).toEqual(['a-new', 'z-old']);
    expect(promote).toHaveBeenCalledTimes(1);
    expect(promote.mock.calls[0][0].label).toBe('a-new');
    publish(entry(2), entry(1));
    await refresher.runOnce();
    publish(entry(2), entry(4), entry(3));
    await refresher.runOnce();
    expect(discover).toHaveBeenCalledTimes(2);
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it('does not promote equal timestamps or republished old entries', async () => {
    const { refresher, publish, discover, promote } = await setup();
    publish(entry(2), entry(1, { updatedAt: '2027-01-01T00:00:00Z' }), entry(3, { deployedAt: entry(2).deployedAt }));
    await refresher.runOnce();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(promote).not.toHaveBeenCalled();
  });

  it('uses a stable portal order when multiple newer deployments have the same timestamp', async () => {
    const { refresher, publish, promote } = await setup();
    publish(entry(2), entry(4, { deployedAt: entry(3).deployedAt }), entry(3));
    await refresher.runOnce();
    expect(promote.mock.calls[0][0].publicConfig.portal.toString()).toBe(entry(3).portal);
  });

  it('promotes in proof-only or funding-only mode without starting operation workers', async () => {
    const { refresher, publish, discover, promote } = await setup(false);
    publish(entry(2), entry(3));
    await refresher.runOnce();
    expect(discover).not.toHaveBeenCalled();
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it('retries a failed promotion without duplicating operation workers', async () => {
    const { refresher, publish, discover, promote, warn } = await setup();
    publish(entry(2), entry(3));
    promote.mockRejectedValueOnce(new Error('enclave unavailable'));
    await refresher.runOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('enclave unavailable'));
    await refresher.runOnce();
    await refresher.runOnce();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(promote).toHaveBeenCalledTimes(2);
  });

  it('recovers after network, HTTP, and malformed manifest failures', async () => {
    const { refresher, publish, fetchImpl, discover, promote, warn } = await setup();
    publish(entry(2), entry(3));
    fetchImpl.mockRejectedValueOnce(new Error('network unavailable'));
    await refresher.runOnce();
    fetchImpl.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await refresher.runOnce();
    fetchImpl.mockResolvedValueOnce(new Response('{broken'));
    await refresher.runOnce();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(discover).not.toHaveBeenCalled();
    expect(promote).not.toHaveBeenCalled();
    await refresher.runOnce();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it('rejects a missing startup portal or changed startup rollup without promoting', async () => {
    const { refresher, publish, discover, promote } = await setup();
    publish(entry(3));
    await refresher.runOnce();
    publish(entry(2, { rollupVersion: '5' }), entry(3, { rollupVersion: '5' }));
    await refresher.runOnce();
    expect(discover).not.toHaveBeenCalled();
    expect(promote).not.toHaveBeenCalled();
    publish(entry(2), entry(3));
    await refresher.runOnce();
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it('does not mark a portal as seen or promote it if worker registration fails', async () => {
    const { refresher, publish, discover, promote } = await setup();
    publish(entry(2), entry(3));
    discover.mockImplementationOnce(() => {
      throw new Error('state path must contain {portal}');
    });
    await refresher.runOnce();
    expect(promote).not.toHaveBeenCalled();
    await refresher.runOnce();
    expect(discover).toHaveBeenCalledTimes(2);
    expect(promote).toHaveBeenCalledTimes(1);
  });

  it('polls for deployments and stops polling on shutdown', async () => {
    const { refresher, publish, fetchImpl, promote } = await setup();
    jest.useFakeTimers();
    refresher.start();
    try {
      await jest.advanceTimersByTimeAsync(0);
      publish(entry(2), entry(3));
      await jest.advanceTimersByTimeAsync(MANIFEST_REFRESH_INTERVAL_MS);
      expect(promote).toHaveBeenCalledTimes(1);
    } finally {
      await refresher.stop();
    }
    const calls = fetchImpl.mock.calls.length;
    await jest.advanceTimersByTimeAsync(MANIFEST_REFRESH_INTERVAL_MS * 2);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it('aborts a pending fetch on shutdown without starting services', async () => {
    const { refresher, fetchImpl, discover, promote, warn } = await setup();
    let signal: AbortSignal | undefined;
    fetchImpl.mockImplementationOnce(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    );
    refresher.start();
    await refresher.stop();
    expect(signal?.aborted).toBe(true);
    expect(discover).not.toHaveBeenCalled();
    expect(promote).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('waits for an in-flight promotion before shutdown completes', async () => {
    const { refresher, publish, promote } = await setup();
    publish(entry(2), entry(3));
    let complete!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => {
      entered = resolve;
    });
    promote.mockImplementationOnce(() => {
      entered();
      return new Promise<void>(resolve => {
        complete = resolve;
      });
    });
    refresher.start();
    await started;
    let stopped = false;
    const stopping = refresher.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    complete();
    await stopping;
    expect(stopped).toBe(true);
  });
});
