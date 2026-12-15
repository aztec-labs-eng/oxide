import type { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import type { UserData } from '@oxide/oxide-lib/attestation/user_data.js';

import { type HostRelease, type VerifiedHost, assertRegistrationWindow, registrationDeadline } from './verification.js';

export interface L1Registration {
  messageKey: string;
  leafIndex: string;
  transactionHash: string;
}

/** Finalized nonce readback proves the journaled transaction cannot still mine. */
export class L1RegistrationNonceConsumed extends Error {
  constructor(readonly transactionHash: string) {
    super(`journaled L1 registration nonce was consumed by another transaction (${transactionHash})`);
    this.name = 'L1RegistrationNonceConsumed';
  }
}

/** The keys the registry holds for an enclave: its secp256k1 key and the SHA-256 hash of its encryption key. */
export interface RegistryKeys {
  publicKeyX: Buffer32;
  publicKeyY: Buffer32;
  encKeyHash: Buffer32;
}

export interface RegistryBinding {
  keys: RegistryKeys;
}

export interface RegistryPort {
  /** Fails unless the TeeRegistry is the reviewed one and accepts this PCR0 hash. */
  assertTopology(pcr0Hash: string): Promise<void>;
  getBinding(teeAddress: string): Promise<RegistryBinding | undefined>;
  /** Read cached staging state, submit missing steps, and wait for successful L1 receipts. */
  stageAttestation(attestation: AttestationData): Promise<void>;
  /** Submit only when no binding exists; return the successful TEEAdded receipt. */
  registerTee(
    attestation: AttestationData,
    onPrepared: (hash: string, signedTransaction: string) => Promise<void>,
  ): Promise<L1Registration>;
  /** Resume a submitted registration transaction whose hash was durably recorded. */
  waitForSubmittedRegistration(hash: string, teeAddress: string, signedTransaction?: string): Promise<L1Registration>;
  /** Recover the registration message after a crash or a prior registration. */
  recoverRegistration(teeAddress: string): Promise<L1Registration>;
}

/** The L2 that receives TeeRegistry registration messages. Nothing consumes them: spends prove their inclusion. */
export interface L2MessagePort {
  /** Fails unless the node serves the L2 of the TeeRegistry. */
  assertTopology(): Promise<void>;
  /** Waits until a checkpointed L2 block holds the message. */
  waitForCheckpointedMessage(messageKey: string): Promise<void>;
}

export interface HostPort {
  fetchAttestation(): Promise<AttestationData>;
  probeSealed(attestation: AttestationData): Promise<void>;
}

export interface JobRecord {
  schemaVersion: 1;
  instanceId: string;
  releaseId: string;
  hostReleaseSha256: string;
  teeAddress: string;
  /** `l2-checkpointed`: a checkpointed L2 block holds the registration message. */
  phase: 'verified' | 'l1-registered' | 'l2-checkpointed' | 'admitted';
  l1?: L1Registration;
  pendingL1RegistrationHash?: string;
  pendingL1RawTransaction?: string;
  updatedAt: string;
}

export interface JobStore {
  load(instanceId: string, teeAddress: string): Promise<JobRecord | undefined>;
  save(record: JobRecord): Promise<void>;
}

export interface RegistrarInput {
  instanceId: string;
  releaseId: string;
  hostReleaseSha256: string;
  hostRelease: HostRelease;
}

/** Serialises the L1 sender across processes; the TeeRegistry adapter checks it before each send. */
export interface L1LockPort {
  acquire(deadlineMs?: number): Promise<void>;
  release(): Promise<void>;
}

export interface RegistrarPorts {
  host: HostPort;
  registry: RegistryPort;
  l2: L2MessagePort;
  store: JobStore;
  l1Lock?: L1LockPort;
  verify(attestation: AttestationData, hostRelease: HostRelease): VerifiedHost;
  now?(): number;
  onPhase?(phase: 'l1' | 'l2' | 'sealed-probe', durationMs: number): void;
}

function sameKeys(a: UserData, b: UserData): boolean {
  return (
    a.publicKeyX.equals(b.publicKeyX) &&
    a.publicKeyY.equals(b.publicKeyY) &&
    a.encryptionPublicKey.equals(b.encryptionPublicKey)
  );
}

function bindsKeys(keys: RegistryKeys, userData: UserData): boolean {
  return (
    keys.publicKeyX.equals(userData.publicKeyX) &&
    keys.publicKeyY.equals(userData.publicKeyY) &&
    keys.encKeyHash.equals(userData.encryptionPublicKey.hash())
  );
}

function assertBinding(binding: RegistryBinding | undefined, host: VerifiedHost): void {
  if (!binding || !bindsKeys(binding.keys, host.attestation.userData)) {
    throw new Error('TeeRegistry binding differs from the attested enclave keys');
  }
}

/** A matching binding or a journaled exact transaction permits aged recovery. */
export function canResumeL1(
  record: JobRecord | undefined,
  binding: RegistryBinding | undefined,
  host: VerifiedHost,
  input: RegistrarInput,
): boolean {
  if (record && (record.releaseId !== input.releaseId || record.hostReleaseSha256 !== input.hostReleaseSha256)) {
    throw new Error('durable registration job belongs to a different reviewed release');
  }
  if (binding) {
    assertBinding(binding, host);
    return true;
  }
  return !!(record?.pendingL1RegistrationHash || record?.l1);
}

/** The L1 sends, which run under the sender lease. Re-reads the binding, since another process may have registered. */
async function submitL1(
  record: JobRecord,
  host: VerifiedHost,
  ports: RegistrarPorts,
  now: () => number,
  onSaved: (record: JobRecord) => void,
): Promise<L1Registration> {
  const binding = await ports.registry.getBinding(host.teeAddress);
  if (binding) {
    assertBinding(binding, host);
    return await ports.registry.recoverRegistration(host.teeAddress);
  }
  if (record.pendingL1RegistrationHash) {
    try {
      const l1 = await ports.registry.waitForSubmittedRegistration(
        record.pendingL1RegistrationHash,
        host.teeAddress,
        record.pendingL1RawTransaction,
      );
      assertBinding(await ports.registry.getBinding(host.teeAddress), host);
      return l1;
    } catch (error) {
      if (!(error instanceof L1RegistrationNonceConsumed)) throw error;
      // A replacement may have registered this host. Recover that binding before considering a new send.
      const recoveredBinding = await ports.registry.getBinding(host.teeAddress);
      if (recoveredBinding) {
        assertBinding(recoveredBinding, host);
        return await ports.registry.recoverRegistration(host.teeAddress);
      }
      record = {
        ...record,
        pendingL1RegistrationHash: undefined,
        pendingL1RawTransaction: undefined,
        updatedAt: new Date(now()).toISOString(),
      };
      await ports.store.save(record);
      onSaved(record);
      // Clear the dead journal before the age check so the coordinator can abandon an expired launch.
    }
  }
  assertRegistrationWindow(host.attestationTimeMs, now());
  await ports.registry.stageAttestation(host.attestation);
  // Another invocation may have registered while staging completed.
  const afterStaging = await ports.registry.getBinding(host.teeAddress);
  if (afterStaging) {
    assertBinding(afterStaging, host);
    return await ports.registry.recoverRegistration(host.teeAddress);
  }
  assertRegistrationWindow(host.attestationTimeMs, now());
  const l1 = await ports.registry.registerTee(host.attestation, async (hash, signedTransaction) => {
    assertRegistrationWindow(host.attestationTimeMs, now());
    const saved: JobRecord = {
      ...record,
      pendingL1RegistrationHash: hash,
      pendingL1RawTransaction: signedTransaction,
      updatedAt: new Date(now()).toISOString(),
    };
    await ports.store.save(saved);
    onSaved(saved);
  });
  assertBinding(await ports.registry.getBinding(host.teeAddress), host);
  return l1;
}

/** One invocation handles one host. Re-invocation re-reads both chains before any write. */
export async function registerHost(input: RegistrarInput, ports: RegistrarPorts): Promise<JobRecord> {
  const now = ports.now ?? Date.now;
  const startedAt = now();
  const attestation = await ports.host.fetchAttestation();
  const host = ports.verify(attestation, input.hostRelease);
  await Promise.all([ports.registry.assertTopology(host.pcr0Hash.toString()), ports.l2.assertTopology()]);
  let record = await ports.store.load(input.instanceId, host.teeAddress);
  if (record && (record.releaseId !== input.releaseId || record.hostReleaseSha256 !== input.hostReleaseSha256)) {
    throw new Error('durable registration job belongs to a different reviewed release');
  }
  record ??= {
    schemaVersion: 1,
    instanceId: input.instanceId,
    releaseId: input.releaseId,
    hostReleaseSha256: input.hostReleaseSha256,
    teeAddress: host.teeAddress,
    phase: 'verified',
    updatedAt: new Date(now()).toISOString(),
  };
  await ports.store.save(record);

  const binding = await ports.registry.getBinding(host.teeAddress);
  let l1: L1Registration;
  if (binding) {
    assertBinding(binding, host);
    l1 = await ports.registry.recoverRegistration(host.teeAddress);
  } else if (record.l1) {
    // A successful receipt without its binding on this readback is inconsistent.
    // Never sign a different L1 transaction or abandon the recorded work.
    throw new Error('durable L1 registration has no TeeRegistry binding at chain readback');
  } else {
    // Recovery checks the journal's nonce before considering a fresh, age-limited submission.
    const resuming = !!record.pendingL1RegistrationHash;
    await ports.l1Lock?.acquire(resuming ? undefined : registrationDeadline(host.attestationTimeMs));
    try {
      l1 = await submitL1(record, host, ports, now, saved => {
        record = saved;
      });
    } finally {
      await ports.l1Lock?.release();
    }
  }
  record = {
    ...record,
    l1,
    pendingL1RegistrationHash: undefined,
    pendingL1RawTransaction: undefined,
    phase: 'l1-registered',
    updatedAt: new Date(now()).toISOString(),
  };
  await ports.store.save(record);
  ports.onPhase?.('l1', now() - startedAt);

  // Spends of this enclave's notes prove the registration message, so the enclave must not serve before it is in a
  // checkpointed block. A proposed block whose slot never checkpoints on L1 is pruned.
  const l2StartedAt = now();
  await ports.l2.waitForCheckpointedMessage(l1.messageKey);
  record = { ...record, phase: 'l2-checkpointed', updatedAt: new Date(now()).toISOString() };
  await ports.store.save(record);
  ports.onPhase?.('l2', now() - l2StartedAt);

  const probeStartedAt = now();
  const current = await ports.host.fetchAttestation();
  if (!sameKeys(current.userData, host.attestation.userData)) {
    throw new Error('host changed enclave identity during registration');
  }
  await ports.host.probeSealed(host.attestation);
  ports.onPhase?.('sealed-probe', now() - probeStartedAt);
  record = { ...record, phase: 'admitted', updatedAt: new Date(now()).toISOString() };
  await ports.store.save(record);
  return record;
}
