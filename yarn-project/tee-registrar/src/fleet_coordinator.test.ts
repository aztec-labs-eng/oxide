import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { EncryptionPublicKey } from '@oxide/oxide-lib/encryption.js';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  type FleetCloud,
  FleetCoordinator,
  type FleetRegistry,
  type ObservedInstance,
  type ReviewedRelease,
} from './fleet_coordinator.js';
import type { FleetState, FleetStore } from './fleet_store.js';
import type { JobRecord } from './registrar.js';
import { type CertificateCheck, RegistrationWindowExpired, type VerifiedHost } from './verification.js';

const teeAddress = `0x${'a'.repeat(40)}`;
const generation = '11111111-1111-4111-8111-111111111111';
const keys = {
  publicKeyX: new Buffer32(Buffer.alloc(32, 1)),
  publicKeyY: new Buffer32(Buffer.alloc(32, 2)),
  encryptionPublicKey: new EncryptionPublicKey(Buffer.alloc(EncryptionPublicKey.SIZE, 3)),
};
const attestation = { attestation: Buffer.alloc(0), userData: keys } as AttestationData;
const fingerprint = createHash('sha256')
  .update(Buffer.concat([keys.publicKeyX.toBuffer(), keys.publicKeyY.toBuffer(), keys.encryptionPublicKey.toBuffer()]))
  .digest('hex');
const release = {
  id: 'release-one',
  asgName: 'oxide-tee-release-one',
  hostRelease: {},
  hostReleaseSha256: 'a'.repeat(64),
} as ReviewedRelease;
// A Nitro leaf certificate expires about 3 hours after the boot attestation.
const leafLifetimeMs = 3 * 60 * 60_000;

function fixture(lifecycle: ObservedInstance['lifecycle']) {
  let now = 1_000_000;
  const attestedAt = now - 1_000;
  const checks: CertificateCheck[] = [];
  let probeFails = false;
  let changedEncryption = false;
  let recoverDrain = false;
  let observed = true;
  let leases: Awaited<ReturnType<FleetRegistry['list']>> = [];
  let instance: ObservedInstance = {
    instanceId: 'i-123abc',
    asgName: release.asgName,
    releaseId: release.id,
    privateIp: '10.82.20.5',
    lifecycle,
  };
  let state: FleetState = {
    instanceId: instance.instanceId,
    owner: 'worker',
    fence: 0,
    claimExpiresAt: 0,
    phase: 'NEW',
  };
  let job: JobRecord | undefined;
  const calls: string[] = [];
  const cloud: FleetCloud = {
    list: async () => (observed ? [instance] : []),
    describe: async () => (observed ? instance : undefined),
    heartbeat: async (_instance, hook) => {
      calls.push(`heartbeat:${hook}`);
    },
    complete: async (_instance, hook, result) => {
      calls.push(`complete:${hook}:${result}`);
      instance = { ...instance, lifecycle: hook === 'tee-admission' ? 'InService' : 'Terminating:Proceed' };
    },
    replace: async () => {
      calls.push('replace');
    },
  };
  const store = {
    acquire: async () => {
      state = { ...state, owner: 'worker', fence: state.fence + 1, claimExpiresAt: now + 90_000 };
      return state;
    },
    heartbeat: async () => state,
    get: async () => state,
    list: async () => [state],
    setIdentity: async (_state: FleetState, tee: string, releaseId: string, identityFingerprint: string) => {
      state = {
        ...state,
        teeAddress: tee.toLowerCase(),
        identityFingerprint,
        bootGeneration: generation,
        releaseId,
        phase: 'REGISTERING',
      };
      return state;
    },
    setPhase: async (_state: FleetState, phase: FleetState['phase'], fields: Partial<FleetState> = {}) => {
      state = { ...state, phase, ...fields };
      return state;
    },
    jobStore: () => ({
      load: async () => job,
      save: async (record: JobRecord) => {
        job = record;
      },
    }),
  } as unknown as FleetStore;
  const registry: FleetRegistry = {
    get: async () =>
      recoverDrain
        ? {
            teeAddress,
            instanceId: instance.instanceId,
            bootGeneration: generation,
            releaseId: release.id,
            ip: instance.privateIp,
            port: 3000,
            status: 'DRAINING',
            leaseExpiresAt: now + 90_000,
            drainDeadlineAt: now + 120_000,
          }
        : undefined,
    list: async () => leases,
    admit: async () => {
      calls.push('admit');
    },
    renewReady: async () => {
      calls.push('renewReady');
      throw new Error('no existing row');
    },
    drain: async () => {
      calls.push('drain');
      if (recoverDrain) throw new Error('already draining');
      return now + 120_000;
    },
    renewDraining: async () => {
      calls.push('renewDraining');
    },
    revoke: async () => {
      calls.push('revoke');
    },
    revokeStale: async () => {
      calls.push('revokeStale');
    },
  };
  const coordinator = new FleetCoordinator({
    cloud,
    store,
    registry,
    releases: new Map([[release.id, release]]),
    owner: 'worker',
    proxyPort: 3000,
    leaseMs: 45_000,
    drainMs: 120_000,
    routerViewMs: 25_000,
    now: () => now,
    host: () => ({
      fetchAttestation: async () =>
        changedEncryption
          ? {
              ...attestation,
              userData: {
                ...keys,
                encryptionPublicKey: new EncryptionPublicKey(Buffer.alloc(EncryptionPublicKey.SIZE, 9)),
              },
            }
          : attestation,
      probeSealed: async () => {
        calls.push('probe');
        if (probeFails) throw new Error('probe failed');
      },
    }),
    verify: (doc, _release, check) => {
      checks.push(check);
      if (check === 'admission' && now > attestedAt + leafLifetimeMs) {
        throw new Error('Nitro leaf certificate is not valid');
      }
      return { teeAddress, attestation: doc, attestationTimeMs: attestedAt } as VerifiedHost;
    },
    canResumeL1: async () =>
      !!job?.pendingL1RegistrationHash || job?.phase === 'l1-registered' || job?.phase === 'admitted',
    register: async () => {
      calls.push('register');
      job = {
        schemaVersion: 1,
        instanceId: instance.instanceId,
        releaseId: release.id,
        hostReleaseSha256: release.hostReleaseSha256,
        teeAddress,
        phase: 'admitted',
        updatedAt: 'now',
      };
      return job;
    },
  });
  return {
    coordinator,
    calls,
    checks,
    state: () => state,
    setNow: (value: number) => {
      now = value;
    },
    setLifecycle: (value: ObservedInstance['lifecycle']) => {
      instance = { ...instance, lifecycle: value };
    },
    failProbe: () => {
      probeFails = true;
    },
    changeEncryptionKey: () => {
      changedEncryption = true;
    },
    recoverExistingDrain: () => {
      recoverDrain = true;
    },
    setReleaseTag: (releaseId: string) => {
      instance = { ...instance, releaseId };
    },
    setState: (value: Partial<FleetState>) => {
      state = { ...state, ...value };
    },
    setObserved: (value: boolean) => {
      observed = value;
    },
    setLeases: (value: Awaited<ReturnType<FleetRegistry['list']>>) => {
      leases = value;
    },
  };
}

test('launch hook completes before the first READY lease, with fresh InService probe', async () => {
  const f = fixture('Pending:Wait');
  await f.coordinator.process('i-123abc');
  assert.equal(f.calls.includes('admit'), false);
  assert.equal(f.state().phase, 'HOOK_COMPLETE');
  assert.ok(f.calls.includes('complete:tee-admission:CONTINUE'));
  await f.coordinator.process('i-123abc');
  assert.equal(f.state().phase, 'READY');
  assert.ok(f.calls.indexOf('probe') < f.calls.indexOf('admit'));
});

test('periodic reconciliation admits a host even when its lifecycle event is missing', async () => {
  const f = fixture('Pending:Wait');
  await f.coordinator.reconcile();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.state().phase, 'HOOK_COMPLETE');
  await f.coordinator.reconcile();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.state().phase, 'READY');
  assert.equal(f.calls.filter(call => call === 'admit').length, 1);
});

test('duplicate prompts in one worker share one active registration', async () => {
  const f = fixture('Pending:Wait');
  const first = f.coordinator.process('i-123abc');
  assert.equal(await f.coordinator.process('i-123abc'), false);
  assert.equal(await first, true);
  assert.equal(f.calls.filter(call => call === 'register').length, 1);
});

test('an unreviewed ASG release is abandoned without registration or a lease', async () => {
  const f = fixture('Pending:Wait');
  f.setReleaseTag('unknown-release');
  await assert.rejects(f.coordinator.process('i-123abc'), /no matching reviewed release/);
  assert.ok(f.calls.includes('complete:tee-admission:ABANDON'));
  assert.equal(f.calls.includes('register'), false);
  assert.equal(f.calls.includes('admit'), false);
});

test('a rolling registrar leaves another release worker and lease untouched', async () => {
  const f = fixture('InService');
  f.setObserved(false);
  f.setState({ teeAddress, bootGeneration: generation, releaseId: 'release-two', phase: 'READY' });
  f.setLeases([
    {
      teeAddress,
      instanceId: 'i-123abc',
      bootGeneration: generation,
      releaseId: 'release-two',
      ip: '10.82.20.5',
      port: 3000,
      status: 'READY',
      leaseExpiresAt: 1_090_000,
    },
  ]);
  await f.coordinator.reconcile();
  assert.equal(await f.coordinator.process('i-123abc'), true);
  assert.equal(f.state().fence, 0);
  assert.equal(f.state().phase, 'READY');
  assert.deepEqual(f.calls, []);
});

test('failed live probe revokes and replaces instead of renewing READY', async () => {
  const f = fixture('InService');
  f.setState({
    teeAddress,
    identityFingerprint: fingerprint,
    bootGeneration: generation,
    releaseId: release.id,
    phase: 'READY',
  });
  f.failProbe();
  await assert.rejects(f.coordinator.process('i-123abc'), /probe failed/);
  assert.ok(f.calls.includes('revoke'));
  assert.ok(f.calls.includes('replace'));
  assert.equal(f.calls.includes('renewReady'), false);
});

test('a changed encryption key cannot retain an old READY generation at the same TEE address', async () => {
  const f = fixture('InService');
  f.setState({
    teeAddress,
    identityFingerprint: fingerprint,
    bootGeneration: generation,
    releaseId: release.id,
    phase: 'READY',
  });
  f.changeEncryptionKey();
  await assert.rejects(f.coordinator.process('i-123abc'), /changed attested identity/);
  assert.ok(f.calls.includes('revoke'));
  assert.ok(f.calls.includes('replace'));
  assert.equal(f.calls.includes('renewReady'), false);
});

test('an admitted host serves and drains after its boot leaf certificate expires', async () => {
  const f = fixture('Pending:Wait');
  await f.coordinator.process('i-123abc');
  await f.coordinator.process('i-123abc');
  assert.equal(f.state().phase, 'READY');
  f.calls.length = 0;
  f.checks.length = 0;
  f.setNow(1_000_000 + leafLifetimeMs + 60 * 60_000);
  await f.coordinator.process('i-123abc');
  assert.equal(f.state().phase, 'READY');
  assert.ok(f.calls.includes('probe'));
  assert.equal(f.calls.includes('replace'), false);
  f.setLifecycle('Terminating:Wait');
  await f.coordinator.process('i-123abc');
  assert.equal(f.state().phase, 'DRAINING');
  assert.ok(f.calls.includes('renewDraining'));
  assert.equal(f.calls.includes('revoke'), false);
  assert.ok(f.checks.length > 0 && f.checks.every(check => check === 'admitted'));
});

test('admission still rejects a boot attestation whose leaf certificate has expired', async () => {
  const f = fixture('Pending:Wait');
  f.setNow(1_000_000 + leafLifetimeMs);
  await assert.rejects(f.coordinator.process('i-123abc'), /leaf certificate is not valid/);
  assert.equal(f.calls.includes('register'), false);
  assert.deepEqual(f.checks, ['admission']);
});

test('termination drains first and completes only after drain plus router view bound', async () => {
  const f = fixture('Terminating:Wait');
  f.setState({
    teeAddress,
    identityFingerprint: fingerprint,
    bootGeneration: generation,
    releaseId: release.id,
    phase: 'READY',
  });
  await f.coordinator.process('i-123abc');
  assert.ok(f.calls.includes('drain'));
  assert.equal(
    f.calls.some(call => call.startsWith('complete:tee-drain')),
    false,
  );
  f.setNow(1_145_001);
  await f.coordinator.process('i-123abc');
  assert.ok(f.calls.includes('revoke'));
  assert.ok(f.calls.includes('complete:tee-drain:CONTINUE'));
});

test('termination recovers a persisted DRAINING row after a crash before deadline journaling', async () => {
  const f = fixture('Terminating:Wait');
  f.setState({
    teeAddress,
    identityFingerprint: fingerprint,
    bootGeneration: generation,
    releaseId: release.id,
    phase: 'READY',
  });
  f.recoverExistingDrain();
  await f.coordinator.process('i-123abc');
  assert.equal(f.state().phase, 'DRAINING');
  assert.equal(f.state().drainDeadlineAt, 1_120_000);
  assert.ok(f.calls.includes('renewDraining'));
  assert.equal(
    f.calls.some(call => call.startsWith('complete:tee-drain')),
    false,
  );
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function twoHostFixture() {
  const ids = ['i-111aaa', 'i-222bbb', 'i-333ccc'];
  const ips = ['10.82.20.1', '10.82.20.2', '10.82.20.3'];
  const instances = new Map(
    ids.map((id, index) => [
      id,
      {
        instanceId: id,
        asgName: release.asgName,
        releaseId: release.id,
        privateIp: ips[index],
        lifecycle: 'Pending:Wait' as ObservedInstance['lifecycle'],
      },
    ]),
  );
  const states = new Map(
    ids.map(id => [
      id,
      {
        instanceId: id,
        owner: 'worker',
        fence: 0,
        claimExpiresAt: 0,
        phase: 'NEW' as FleetState['phase'],
      } as FleetState,
    ]),
  );
  const jobs = new Map<string, JobRecord>();
  const finalized = new Set<string>();
  const times = new Map(ids.map(id => [id, 1_000_000 - 1_000]));
  const addresses = new Map(ids.map((id, index) => [id, `0x${String(index + 1).repeat(40)}`]));
  const attestations = new Map(
    ids.map((id, index) => [
      id,
      {
        ...attestation,
        userData: {
          ...keys,
          encryptionPublicKey: new EncryptionPublicKey(Buffer.alloc(EncryptionPublicKey.SIZE, index + 4)),
        },
      },
    ]),
  );
  const firstEntered = deferred();
  const firstRelease = deferred();
  const calls: string[] = [];
  let now = 1_000_000;
  let holdFirst = true;
  let stageExpiry: string | undefined;
  const timers = new Set<{ at: number; callback: () => void }>();
  const cloud: FleetCloud = {
    list: async () => [...instances.values()],
    describe: async id => instances.get(id),
    heartbeat: async instance => {
      calls.push(`heartbeat:${instance.instanceId}`);
    },
    complete: async (instance, _hook, result) => {
      calls.push(`complete:${instance.instanceId}:${result}`);
      instances.set(instance.instanceId, {
        ...instances.get(instance.instanceId)!,
        lifecycle: result === 'ABANDON' ? 'Terminating:Proceed' : 'InService',
      });
    },
    replace: async instance => {
      calls.push(`replace:${instance.instanceId}`);
    },
  };
  const store = {
    acquire: async (id: string) => {
      const state = states.get(id)!;
      const next = { ...state, fence: state.fence + 1, claimExpiresAt: now + 90_000 };
      states.set(id, next);
      return next;
    },
    heartbeat: async (state: FleetState) => {
      const next = { ...states.get(state.instanceId)!, claimExpiresAt: now + 90_000 };
      states.set(state.instanceId, next);
      return next;
    },
    get: async (id: string) => states.get(id),
    list: async () => [...states.values()],
    setIdentity: async (state: FleetState, tee: string, releaseId: string, identityFingerprint: string) => {
      const next = {
        ...states.get(state.instanceId)!,
        teeAddress: tee.toLowerCase(),
        releaseId,
        identityFingerprint,
        bootGeneration: generation,
        phase: 'REGISTERING' as const,
      };
      states.set(state.instanceId, next);
      return next;
    },
    setPhase: async (state: FleetState, phase: FleetState['phase'], fields: Partial<FleetState> = {}) => {
      const next = { ...states.get(state.instanceId)!, phase, ...fields };
      states.set(state.instanceId, next);
      return next;
    },
    jobStore: (state: FleetState) => ({
      load: async () => jobs.get(state.instanceId),
      save: async (job: JobRecord) => {
        jobs.set(state.instanceId, job);
      },
    }),
  } as unknown as FleetStore;
  const registry: FleetRegistry = {
    get: async () => undefined,
    list: async () => [],
    admit: async admission => {
      calls.push(`admit:${admission.instanceId}`);
    },
    renewReady: async () => {
      throw new Error('no existing row');
    },
    drain: async () => now + 120_000,
    renewDraining: async () => {},
    revoke: async () => {},
    revokeStale: async () => {},
  };
  const coordinator = new FleetCoordinator({
    cloud,
    store,
    registry,
    releases: new Map([[release.id, release]]),
    owner: 'worker',
    proxyPort: 3000,
    leaseMs: 45_000,
    drainMs: 120_000,
    routerViewMs: 25_000,
    now: () => now,
    schedule: (delay, callback) => {
      const timer = { at: now + delay, callback };
      timers.add(timer);
      return () => {
        timers.delete(timer);
      };
    },
    host: url => {
      const index = ips.findIndex(ip => url.includes(ip));
      return { fetchAttestation: async () => attestations.get(ids[index])!, probeSealed: async () => {} };
    },
    verify: doc => {
      const id = [...attestations].find(([, value]) => value === doc)?.[0]!;
      return { teeAddress: addresses.get(id)!, attestation: doc, attestationTimeMs: times.get(id)! } as VerifiedHost;
    },
    canResumeL1: async (_release, instance) => {
      calls.push(`readL1:${instance.instanceId}`);
      return (
        finalized.has(instance.instanceId) ||
        !!jobs.get(instance.instanceId)?.pendingL1RegistrationHash ||
        jobs.get(instance.instanceId)?.phase === 'admitted'
      );
    },
    register: async (_release, instance) => {
      calls.push(`register:${instance.instanceId}`);
      if (instance.instanceId === ids[0] && holdFirst) {
        firstEntered.resolve();
        await firstRelease.promise;
      }
      if (stageExpiry === instance.instanceId)
        throw new RegistrationWindowExpired(times.get(instance.instanceId)! + 50 * 60_000);
      const job: JobRecord = {
        schemaVersion: 1,
        instanceId: instance.instanceId,
        releaseId: release.id,
        hostReleaseSha256: release.hostReleaseSha256,
        teeAddress: addresses.get(instance.instanceId)!,
        phase: 'admitted',
        updatedAt: 'now',
      };
      jobs.set(instance.instanceId, job);
      return job;
    },
  });
  return {
    ids,
    coordinator,
    calls,
    states,
    jobs,
    finalized,
    instances,
    times,
    firstEntered,
    firstRelease,
    setHoldFirst: (value: boolean) => {
      holdFirst = value;
    },
    expireDuringStaging: (id: string) => {
      stageExpiry = id;
    },
    advance: (to: number) => {
      now = to;
      // Model claim heartbeats during the wall-clock wait.
      for (const [id, state] of states) if (state.fence) states.set(id, { ...state, claimExpiresAt: now + 90_000 });
      for (const timer of [...timers])
        if (timer.at <= now) {
          timers.delete(timer);
          timer.callback();
        }
    },
  };
}

test('two distinct launches register serially before the second deadline', async () => {
  const f = twoHostFixture();
  const first = f.coordinator.process(f.ids[0]);
  await f.firstEntered.promise;
  const second = f.coordinator.process(f.ids[1]);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(
    f.calls.filter(call => call.startsWith('register:')),
    [`register:${f.ids[0]}`],
  );
  f.firstRelease.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(
    f.calls.filter(call => call.startsWith('register:')),
    [`register:${f.ids[0]}`, `register:${f.ids[1]}`],
  );
  assert.equal(f.calls.filter(call => call.endsWith(':CONTINUE')).length, 2);
});

test('an expired second waiter abandons promptly and frees the slot for a later launch', async () => {
  const f = twoHostFixture();
  const first = f.coordinator.process(f.ids[0]);
  await f.firstEntered.promise;
  const second = f.coordinator.process(f.ids[1]);
  await new Promise<void>(resolve => setImmediate(resolve));
  f.advance(1_000_000 - 1_000 + 50 * 60_000 + 1);
  await second;
  assert.equal(f.states.get(f.ids[1])?.phase, 'FAILED');
  assert.match(f.states.get(f.ids[1])?.lastError ?? '', /window expired/);
  assert.ok(f.calls.includes(`complete:${f.ids[1]}:ABANDON`));
  assert.equal(f.calls.includes(`register:${f.ids[1]}`), false);
  assert.equal(
    f.calls.some(call => call.startsWith('admit:')),
    false,
  );
  f.times.set(f.ids[2], 1_000_000 - 1_000 + 50 * 60_000 + 1);
  const third = f.coordinator.process(f.ids[2]);
  f.firstRelease.resolve();
  await Promise.all([first, third]);
  assert.ok(f.calls.includes(`register:${f.ids[2]}`));
});

test('an aged launch resumes a journaled L1 send without abandoning', async () => {
  const f = twoHostFixture();
  f.jobs.set(f.ids[1], {
    schemaVersion: 1,
    instanceId: f.ids[1],
    releaseId: release.id,
    hostReleaseSha256: release.hostReleaseSha256,
    teeAddress: `0x${'2'.repeat(40)}`,
    phase: 'verified',
    pendingL1RegistrationHash: '0xhash',
    pendingL1RawTransaction: '0xraw',
    updatedAt: 'now',
  });
  f.advance(1_000_000 - 1_000 + 50 * 60_000 + 1);
  await f.coordinator.process(f.ids[1]);
  assert.ok(f.calls.includes(`register:${f.ids[1]}`));
  assert.equal(f.calls.includes(`complete:${f.ids[1]}:ABANDON`), false);
});

test('an aged launch resumes recorded L1 work without abandoning', async () => {
  const f = twoHostFixture();
  f.finalized.add(f.ids[1]);
  f.advance(1_000_000 - 1_000 + 50 * 60_000 + 1);
  await f.coordinator.process(f.ids[1]);
  assert.ok(f.calls.includes(`readL1:${f.ids[1]}`));
  assert.ok(f.calls.includes(`complete:${f.ids[1]}:CONTINUE`));
  assert.equal(f.calls.includes(`complete:${f.ids[1]}:ABANDON`), false);
});

test('a queued launch with a journaled L1 send remains recoverable after its deadline', async () => {
  const f = twoHostFixture();
  f.jobs.set(f.ids[1], {
    schemaVersion: 1,
    instanceId: f.ids[1],
    releaseId: release.id,
    hostReleaseSha256: release.hostReleaseSha256,
    teeAddress: `0x${'2'.repeat(40)}`,
    phase: 'verified',
    pendingL1RegistrationHash: '0xhash',
    pendingL1RawTransaction: '0xraw',
    updatedAt: 'now',
  });
  const first = f.coordinator.process(f.ids[0]);
  await f.firstEntered.promise;
  const second = f.coordinator.process(f.ids[1]);
  await new Promise<void>(resolve => setImmediate(resolve));
  f.advance(1_000_000 - 1_000 + 50 * 60_000 + 1);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.calls.includes(`complete:${f.ids[1]}:ABANDON`), false);
  f.firstRelease.resolve();
  await Promise.all([first, second]);
  assert.ok(f.calls.includes(`register:${f.ids[1]}`));
  assert.ok(f.calls.includes(`complete:${f.ids[1]}:CONTINUE`));
});

test('expiry during L1 staging records failure and abandons the current hook', async () => {
  const f = twoHostFixture();
  f.expireDuringStaging(f.ids[1]);
  await f.coordinator.process(f.ids[1]);
  assert.equal(f.states.get(f.ids[1])?.phase, 'FAILED');
  assert.ok(f.calls.includes(`complete:${f.ids[1]}:ABANDON`));
});

for (const change of ['lifecycle', 'release', 'identity', 'claim'] as const) {
  test(`a ${change} change during the wait prevents stale hook completion and registration`, async () => {
    const f = twoHostFixture();
    const first = f.coordinator.process(f.ids[0]);
    await f.firstEntered.promise;
    const second = f.coordinator.process(f.ids[1]);
    await new Promise<void>(resolve => setImmediate(resolve));
    const instance = f.instances.get(f.ids[1])!;
    if (change === 'lifecycle') f.instances.set(f.ids[1], { ...instance, lifecycle: 'Terminating:Wait' });
    if (change === 'release') f.instances.set(f.ids[1], { ...instance, releaseId: 'other' });
    if (change === 'identity') f.states.set(f.ids[1], { ...f.states.get(f.ids[1])!, identityFingerprint: 'changed' });
    if (change === 'claim') f.states.set(f.ids[1], { ...f.states.get(f.ids[1])!, fence: 999 });
    f.firstRelease.resolve();
    await first;
    await assert.rejects(second);
    assert.equal(f.calls.includes(`register:${f.ids[1]}`), false);
    assert.equal(f.calls.includes(`complete:${f.ids[1]}:ABANDON`), false);
    assert.equal(
      f.calls.some(call => call.startsWith('admit:')),
      false,
    );
  });
}

test('a changed lifecycle at timeout cannot abandon a stale launch hook', async () => {
  const f = twoHostFixture();
  const first = f.coordinator.process(f.ids[0]);
  await f.firstEntered.promise;
  const second = f.coordinator.process(f.ids[1]);
  await new Promise<void>(resolve => setImmediate(resolve));
  const instance = f.instances.get(f.ids[1])!;
  f.instances.set(f.ids[1], { ...instance, lifecycle: 'Terminating:Wait' });
  f.advance(1_000_000 - 1_000 + 50 * 60_000 + 1);
  await assert.rejects(second, /AWS instance changed/);
  assert.equal(f.calls.includes(`complete:${f.ids[1]}:ABANDON`), false);
  f.firstRelease.resolve();
  await first;
});
