import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import type { Admission, LeaseIdentity, WorkerClaim } from '@oxide/tee-router/registry-writer';
import type { TeeTarget } from '@oxide/tee-router/registry-writer';

import { createHash } from 'node:crypto';

import type { FleetState, FleetStore } from './fleet_store.js';
import type { HostPort, JobRecord, JobStore } from './registrar.js';
import {
  type CertificateCheck,
  type HostRelease,
  RegistrationWindowExpired,
  type VerifiedHost,
  registrationDeadline,
} from './verification.js';

export type Lifecycle =
  | 'Pending:Wait'
  | 'Pending:Proceed'
  | 'InService'
  | 'Terminating:Wait'
  | 'Terminating:Proceed'
  | 'Terminated';

export interface ObservedInstance {
  instanceId: string;
  asgName: string;
  releaseId: string;
  privateIp: string;
  lifecycle: Lifecycle;
}

export interface FleetCloud {
  list(): Promise<ObservedInstance[]>;
  describe(instanceId: string): Promise<ObservedInstance | undefined>;
  heartbeat(instance: ObservedInstance, hook: 'tee-admission' | 'tee-drain'): Promise<void>;
  complete(
    instance: ObservedInstance,
    hook: 'tee-admission' | 'tee-drain',
    result: 'CONTINUE' | 'ABANDON',
  ): Promise<void>;
  replace(instance: ObservedInstance): Promise<void>;
}

export interface ReviewedRelease {
  id: string;
  asgName: string;
  hostRelease: HostRelease;
  hostReleaseSha256: string;
}

export interface FleetRegistry {
  get(identity: LeaseIdentity): Promise<TeeTarget | undefined>;
  list(): Promise<TeeTarget[]>;
  admit(admission: Admission, claim: WorkerClaim, leaseMs: number): Promise<void>;
  renewReady(identity: LeaseIdentity, claim: WorkerClaim, leaseMs: number): Promise<void>;
  drain(identity: LeaseIdentity, claim: WorkerClaim, drainMs: number): Promise<number>;
  renewDraining(identity: LeaseIdentity, claim: WorkerClaim, deadline: number, leaseMs: number): Promise<void>;
  revoke(identity: LeaseIdentity, claim: WorkerClaim): Promise<void>;
  revokeStale(identity: LeaseIdentity): Promise<void>;
}

export interface FleetPorts {
  cloud: FleetCloud;
  store: FleetStore;
  registry: FleetRegistry;
  host(url: string): HostPort;
  verify(attestation: AttestationData, release: ReviewedRelease, check: CertificateCheck): VerifiedHost;
  register(release: ReviewedRelease, instance: ObservedInstance, host: HostPort, jobs: JobStore): Promise<JobRecord>;
  canResumeL1(
    release: ReviewedRelease,
    instance: ObservedInstance,
    verified: VerifiedHost,
    jobs: JobStore,
  ): Promise<boolean>;
  releases: ReadonlyMap<string, ReviewedRelease>;
  owner: string;
  proxyPort: number;
  leaseMs: number;
  drainMs: number;
  routerViewMs: number;
  now?(): number;
  schedule?(delayMs: number, callback: () => void): () => void;
  log?(message: string, fields?: Record<string, unknown>): void;
}

/** Events wake the worker; the AWS scan and durable rows decide what is true. */
export class FleetCoordinator {
  private readonly active = new Set<string>();
  private readonly registrationWaiters: Array<{
    grant: (release: () => void) => void;
    expire: () => void;
    cancelTimer: () => void;
  }> = [];
  private registrationBusy = false;
  private readonly now: () => number;
  private readonly log: NonNullable<FleetPorts['log']>;

  constructor(private readonly ports: FleetPorts) {
    this.now = ports.now ?? Date.now;
    this.log = ports.log ?? (() => {});
    if (
      ports.leaseMs < 5_000 ||
      ports.leaseMs > 300_000 ||
      ports.drainMs < 1_000 ||
      ports.drainMs + ports.routerViewMs >= 300_000 ||
      ports.proxyPort < 1 ||
      ports.proxyPort > 65535
    ) {
      throw new Error('invalid fleet lease, drain, view, or proxy configuration');
    }
  }

  async reconcile(): Promise<void> {
    const [instances, rows] = await Promise.all([this.ports.cloud.list(), this.ports.store.list()]);
    let leases: TeeTarget[] = [];
    try {
      leases = await this.ports.registry.list();
    } catch (error) {
      this.log('registry scan failed; lease expiry remains the safety bound', { error: String(error) });
    }
    const byId = new Map(rows.map(row => [row.instanceId, row]));
    for (const lease of leases) {
      if (!this.ports.releases.has(lease.releaseId)) continue;
      const current = byId.get(lease.instanceId);
      if (!current || current.bootGeneration !== lease.bootGeneration || current.teeAddress !== lease.teeAddress) {
        void this.ports.registry.revokeStale(lease).catch(error => {
          this.log('stale identity cleanup failed', { instanceId: lease.instanceId, error: String(error) });
        });
      }
    }
    const ids = new Set([
      ...instances.map(instance => instance.instanceId),
      ...rows
        .filter(row => row.phase !== 'DONE' && row.releaseId && this.ports.releases.has(row.releaseId))
        .map(row => row.instanceId),
    ]);
    for (const id of ids) {
      void this.process(id).catch(error => {
        this.log('reconciliation failed', { instanceId: id, error: String(error) });
      });
    }
  }

  /** Returns false only when an invocation in this process already owns the work. */
  async process(instanceId: string): Promise<boolean> {
    if (this.active.has(instanceId)) return false;
    this.active.add(instanceId);
    let claimTimer: NodeJS.Timeout | undefined;
    let hookTimer: NodeJS.Timeout | undefined;
    let state: FleetState | undefined;
    let heartbeatError: unknown;
    try {
      const instance = await this.ports.cloud.describe(instanceId);
      if (!instance) {
        const previous = await this.ports.store.get(instanceId);
        if (!previous?.releaseId || !this.ports.releases.has(previous.releaseId)) return true;
      }
      state = await this.ports.store.acquire(instanceId, this.ports.owner, 90_000);
      if (!state) return true; // Another worker owns it; reconciliation is still authoritative.
      const initial = state;
      claimTimer = setInterval(() => {
        void this.ports.store.heartbeat(initial, 90_000).catch(error => {
          heartbeatError = error;
        });
      }, 20_000);
      if (!instance || instance.lifecycle === 'Terminated') {
        await this.remove(state);
        return true;
      }
      const release = this.ports.releases.get(instance.releaseId);
      if (!release || release.asgName !== instance.asgName || !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(instance.privateIp)) {
        if (instance.lifecycle === 'Pending:Wait') {
          await this.ports.cloud.complete(instance, 'tee-admission', 'ABANDON');
        } else if (instance.lifecycle === 'InService') {
          await this.tryRevoke(state);
          await this.ports.cloud.replace(instance);
        } else if (instance.lifecycle === 'Terminating:Wait') {
          await this.tryRevoke(state);
          await this.ports.cloud.complete(instance, 'tee-drain', 'CONTINUE');
        }
        await this.ports.store.setPhase(state, 'FAILED', { lastError: 'no matching reviewed release and ASG' });
        throw new Error(`instance ${instanceId} has no matching reviewed release and ASG`);
      }
      if (instance.lifecycle === 'Pending:Wait' || instance.lifecycle === 'Terminating:Wait') {
        const hook = instance.lifecycle === 'Pending:Wait' ? 'tee-admission' : 'tee-drain';
        hookTimer = setInterval(() => {
          void this.ports.cloud.heartbeat(instance, hook).catch(error => {
            heartbeatError = error;
          });
        }, 60_000);
        await this.ports.cloud.heartbeat(instance, hook);
      }
      if (heartbeatError) throw heartbeatError;
      if (instance.lifecycle === 'Pending:Wait') {
        await this.launch(state, instance, release);
      } else if (instance.lifecycle === 'InService') {
        await this.serving(state, instance, release);
      } else if (instance.lifecycle === 'Terminating:Wait') {
        await this.terminating(state, instance);
      } else if (instance.lifecycle === 'Terminating:Proceed') {
        await this.remove(state);
      }
      if (heartbeatError) throw heartbeatError;
      return true;
    } finally {
      if (claimTimer) clearInterval(claimTimer);
      if (hookTimer) clearInterval(hookTimer);
      this.active.delete(instanceId);
    }
  }

  private claim(state: FleetState): WorkerClaim {
    return { owner: state.owner, fence: state.fence };
  }
  private fingerprint(attestation: AttestationData): string {
    const { publicKeyX, publicKeyY, encryptionPublicKey } = attestation.userData;
    const hash = createHash('sha256');
    for (const key of [publicKeyX.toBuffer(), publicKeyY.toBuffer(), encryptionPublicKey.toBuffer()]) {
      hash.update(key);
    }
    return hash.digest('hex');
  }
  private identity(state: FleetState): LeaseIdentity {
    if (!state.teeAddress || !state.bootGeneration) throw new Error('fleet row has no attested identity');
    return { instanceId: state.instanceId, teeAddress: state.teeAddress, bootGeneration: state.bootGeneration };
  }
  private host(instance: ObservedInstance): HostPort {
    return this.ports.host(`http://${instance.privateIp}:${this.ports.proxyPort}/rpc`);
  }

  private async checkedHost(
    instance: ObservedInstance,
    release: ReviewedRelease,
    check: CertificateCheck,
  ): Promise<{ host: HostPort; verified: VerifiedHost }> {
    const host = this.host(instance);
    const verified = this.ports.verify(await host.fetchAttestation(), release, check);
    return { host, verified };
  }

  private async assertCurrent(
    state: FleetState,
    instance: ObservedInstance,
    release: ReviewedRelease,
    expectedLifecycle: Lifecycle,
  ): Promise<HostPort> {
    const current = await this.ports.cloud.describe(instance.instanceId);
    if (
      !current ||
      current.lifecycle !== expectedLifecycle ||
      current.asgName !== instance.asgName ||
      current.releaseId !== release.id ||
      current.privateIp !== instance.privateIp
    ) {
      throw new Error('AWS instance changed during admission');
    }
    const { host, verified } = await this.checkedHost(
      current,
      release,
      expectedLifecycle === 'Pending:Wait' ? 'admission' : 'admitted',
    );
    if (
      verified.teeAddress.toLowerCase() !== state.teeAddress ||
      this.fingerprint(verified.attestation) !== state.identityFingerprint
    ) {
      throw new Error('host changed attested identity');
    }
    const claim = await this.ports.store.get(state.instanceId);
    if (
      !claim ||
      claim.owner !== state.owner ||
      claim.fence !== state.fence ||
      claim.bootGeneration !== state.bootGeneration ||
      claim.teeAddress !== state.teeAddress ||
      claim.identityFingerprint !== state.identityFingerprint ||
      claim.releaseId !== state.releaseId ||
      claim.claimExpiresAt <= this.now()
    ) {
      throw new Error('worker lost the current boot claim');
    }
    return host;
  }

  private releaseRegistrationSlot = (): void => {
    const next = this.registrationWaiters.shift();
    if (next) {
      next.cancelTimer();
      next.grant(this.releaseRegistrationSlot);
    } else {
      this.registrationBusy = false;
    }
  };

  private async registrationSlot(deadlineMs?: number): Promise<(() => void) | undefined> {
    if (!this.registrationBusy) {
      this.registrationBusy = true;
      return this.releaseRegistrationSlot;
    }
    if (deadlineMs !== undefined && this.now() > deadlineMs) return undefined;
    return await new Promise<(() => void) | undefined>(resolve => {
      const waiter = {
        grant: (release: () => void) => resolve(release),
        expire: () => {
          const index = this.registrationWaiters.indexOf(waiter);
          if (index < 0) return;
          this.registrationWaiters.splice(index, 1);
          resolve(undefined);
        },
        cancelTimer: () => {},
      };
      if (deadlineMs !== undefined) {
        const delay = Math.max(0, deadlineMs - this.now() + 1);
        if (this.ports.schedule) waiter.cancelTimer = this.ports.schedule(delay, waiter.expire);
        else {
          const timer = setTimeout(waiter.expire, delay);
          waiter.cancelTimer = () => clearTimeout(timer);
        }
      }
      this.registrationWaiters.push(waiter);
    });
  }

  private async abandonExpired(
    state: FleetState,
    instance: ObservedInstance,
    release: ReviewedRelease,
    verified: VerifiedHost,
    queuedAt: number,
  ): Promise<boolean> {
    // Read the current hook and fenced identity before making an irreversible decision.
    await this.assertCurrent(state, instance, release, 'Pending:Wait');
    if (await this.ports.canResumeL1(release, instance, verified, this.ports.store.jobStore(state))) {
      this.log('aged attestation resumes existing L1 registration', {
        instanceId: instance.instanceId,
        queueWaitMs: this.now() - queuedAt,
      });
      return false;
    }
    const reason = 'attestation registration window expired before new L1 submission';
    await this.ports.store.setPhase(state, 'FAILED', { lastError: reason });
    await this.assertCurrent(state, instance, release, 'Pending:Wait');
    await this.ports.cloud.complete(instance, 'tee-admission', 'ABANDON');
    this.log('launch abandoned after registration window expired', {
      instanceId: instance.instanceId,
      deadlineMs: registrationDeadline(verified.attestationTimeMs),
      queueWaitMs: this.now() - queuedAt,
    });
    return true;
  }

  private async launch(state: FleetState, instance: ObservedInstance, release: ReviewedRelease): Promise<void> {
    const { host, verified } = await this.checkedHost(instance, release, 'admission');
    const fingerprint = this.fingerprint(verified.attestation);
    if (
      state.teeAddress &&
      (state.teeAddress !== verified.teeAddress.toLowerCase() ||
        state.identityFingerprint !== fingerprint ||
        state.releaseId !== release.id)
    )
      await this.tryRevoke(state);
    if (
      state.teeAddress !== verified.teeAddress.toLowerCase() ||
      state.identityFingerprint !== fingerprint ||
      state.releaseId !== release.id
    ) {
      state = await this.ports.store.setIdentity(state, verified.teeAddress, release.id, fingerprint);
    }
    // The single funded account retains one complete registration at a time.
    // Expired waiters leave the queue even if an earlier registration stalls.
    const queuedAt = this.now();
    const deadlineMs = registrationDeadline(verified.attestationTimeMs);
    let canResume = false;
    if (this.now() > deadlineMs) {
      if (await this.abandonExpired(state, instance, release, verified, queuedAt)) return;
      canResume = true;
    }
    let decision: JobRecord;
    for (;;) {
      const releaseSlot = await this.registrationSlot(canResume ? undefined : deadlineMs);
      if (!releaseSlot) {
        if (await this.abandonExpired(state, instance, release, verified, queuedAt)) return;
        canResume = true;
        continue;
      }
      try {
        const currentHost = await this.assertCurrent(state, instance, release, 'Pending:Wait');
        if (!canResume && this.now() > deadlineMs) throw new RegistrationWindowExpired(deadlineMs);
        this.log('registration slot acquired', {
          instanceId: instance.instanceId,
          queueWaitMs: this.now() - queuedAt,
          deadlineMs,
        });
        decision = await this.ports.register(release, instance, currentHost, this.ports.store.jobStore(state));
        break;
      } catch (error) {
        if (!(error instanceof RegistrationWindowExpired)) throw error;
      } finally {
        releaseSlot();
      }
      if (await this.abandonExpired(state, instance, release, verified, queuedAt)) return;
      canResume = true;
    }
    if (decision.phase !== 'admitted' || decision.teeAddress.toLowerCase() !== state.teeAddress) {
      throw new Error('registrar did not admit the current identity');
    }
    await this.assertCurrent(state, instance, release, 'Pending:Wait');
    await this.ports.cloud.complete(instance, 'tee-admission', 'CONTINUE');
    await this.ports.store.setPhase(state, 'HOOK_COMPLETE');
    // InService is a separate AWS observation. Reconciliation writes the first lease.
  }

  private async serving(state: FleetState, instance: ObservedInstance, release: ReviewedRelease): Promise<void> {
    if (!state.teeAddress || !state.bootGeneration || state.releaseId !== release.id) {
      await this.ports.cloud.replace(instance);
      await this.ports.store.setPhase(state, 'FAILED', { lastError: 'InService host lacks reviewed admission' });
      return;
    }
    let host: HostPort;
    let attestation: AttestationData;
    try {
      const probeStartedAt = this.now();
      host = await this.assertCurrent(state, instance, release, 'InService');
      attestation = await host.fetchAttestation();
      const verified = this.ports.verify(attestation, release, 'admitted');
      if (
        verified.teeAddress.toLowerCase() !== state.teeAddress ||
        this.fingerprint(attestation) !== state.identityFingerprint
      )
        throw new Error('serving identity changed');
      await host.probeSealed(attestation);
      await this.assertCurrent(state, instance, release, 'InService');
      this.log('sealed live probe passed', {
        instanceId: instance.instanceId,
        durationMs: this.now() - probeStartedAt,
      });
    } catch (error) {
      const currentClaim = await this.ports.store.get(state.instanceId);
      if (currentClaim?.owner !== state.owner || currentClaim.fence !== state.fence) throw error;
      await this.tryRevoke(state);
      await this.ports.cloud.replace(instance);
      await this.ports.store.setPhase(state, 'FAILED', { lastError: String(error) });
      throw error;
    }
    const identity = this.identity(state);
    try {
      await this.ports.registry.renewReady(identity, this.claim(state), this.ports.leaseMs);
    } catch {
      // A lease may have expired while the worker was down. Re-admission still
      // requires the durable registration, current AWS claim, and fresh probe above.
      const job = await this.ports.store.jobStore(state).load(state.instanceId, state.teeAddress);
      if (job?.phase !== 'admitted') {
        await this.ports.cloud.replace(instance);
        throw new Error('no durable admitted registration for InService host');
      }
      const admission: Admission = {
        ...identity,
        releaseId: release.id,
        ip: instance.privateIp,
        port: this.ports.proxyPort,
      };
      await this.ports.registry.admit(admission, this.claim(state), this.ports.leaseMs);
    }
    await this.ports.store.setPhase(state, 'READY', { lastProbeAt: this.now() });
  }

  private async terminating(state: FleetState, instance: ObservedInstance): Promise<void> {
    if (!state.teeAddress || !state.bootGeneration || state.phase === 'DONE') {
      await this.ports.cloud.complete(instance, 'tee-drain', 'CONTINUE');
      return;
    }
    if (state.phase !== 'DRAINING') {
      try {
        const deadline = await this.ports.registry.drain(this.identity(state), this.claim(state), this.ports.drainMs);
        state = await this.ports.store.setPhase(state, 'DRAINING', { drainDeadlineAt: deadline });
        this.log('identity draining', { instanceId: instance.instanceId, deadline });
      } catch (error) {
        const row = await this.ports.registry.get(this.identity(state)).catch(() => undefined);
        if (row?.status === 'DRAINING' && row.drainDeadlineAt !== undefined) {
          // Recover a crash after the registry transition but before the
          // deadline was copied into the durable fleet claim.
          state = await this.ports.store.setPhase(state, 'DRAINING', { drainDeadlineAt: row.drainDeadlineAt });
        } else {
          await this.tryRevoke(state);
          await this.ports.cloud.complete(instance, 'tee-drain', 'CONTINUE');
          throw error;
        }
      }
    }
    const deadline = state.drainDeadlineAt;
    if (deadline === undefined) throw new Error('drain deadline was not persisted');
    if (this.now() < deadline) {
      try {
        const release = this.ports.releases.get(instance.releaseId);
        if (!release) throw new Error('draining release is no longer reviewed');
        const { host, verified } = await this.checkedHost(instance, release, 'admitted');
        if (
          verified.teeAddress.toLowerCase() !== state.teeAddress ||
          this.fingerprint(verified.attestation) !== state.identityFingerprint
        ) {
          throw new Error('draining identity changed');
        }
        await host.probeSealed(verified.attestation);
        await this.assertCurrent(state, instance, release, 'Terminating:Wait');
        await this.ports.registry.renewDraining(this.identity(state), this.claim(state), deadline, this.ports.leaseMs);
        await this.ports.store.setPhase(state, 'DRAINING', { lastProbeAt: this.now() });
      } catch (error) {
        await this.tryRevoke(state);
        await this.ports.cloud.complete(instance, 'tee-drain', 'CONTINUE');
        throw error;
      }
      return;
    }
    if (this.now() < deadline + this.ports.routerViewMs) return;
    await this.tryRevoke(state);
    await this.ports.cloud.complete(instance, 'tee-drain', 'CONTINUE');
    this.log('drain completed', { instanceId: instance.instanceId, deadline });
    await this.ports.store.setPhase(state, 'DONE');
  }

  private async remove(state: FleetState): Promise<void> {
    if (state.teeAddress && state.bootGeneration) await this.tryRevoke(state);
    await this.ports.store.setPhase(state, 'DONE');
  }

  private async tryRevoke(state: FleetState): Promise<void> {
    try {
      await this.ports.registry.revoke(this.identity(state), this.claim(state));
    } catch (error) {
      // A missing row or registry outage is bounded by the short lease. Keep reconciling.
      this.log('revoke failed; waiting for lease expiry', { instanceId: state.instanceId, error: String(error) });
    }
  }
}
