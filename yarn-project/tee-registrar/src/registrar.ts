import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import type { UserData } from '@oxide/oxide-lib/attestation/user_data.js';

import { assertRegistrationWindow, type ReleaseManifest, type VerifiedHost } from './verification.js';

export interface L1Registration {
  messageKey: string;
  leafIndex: string;
  transactionHash: string;
}

export interface PortalBinding {
  pcr0Hash: string;
  keys: UserData;
}

export interface PortalPort {
  assertTopology(manifest: ReleaseManifest): Promise<void>;
  isPcr0Approved(pcr0Hash: string): Promise<boolean>;
  getBinding(teeAddress: string): Promise<PortalBinding | undefined>;
  /** Read cached staging state, submit missing steps, and wait for successful L1 receipts. */
  stageAttestation(attestation: AttestationData): Promise<void>;
  /** Submit only when no binding exists; return the finalized TEEAdded message. */
  registerTee(attestation: AttestationData, onPrepared: (hash: string, signedTransaction: string) => Promise<void>): Promise<L1Registration>;
  /** Resume a submitted registration transaction whose hash was durably recorded. */
  waitForSubmittedRegistration(hash: string, teeAddress: string, signedTransaction?: string): Promise<L1Registration>;
  /** Recover a finalized TEEAdded event after a crash or a prior registration. */
  recoverRegistration(teeAddress: string): Promise<L1Registration>;
}

export interface TokenPort {
  assertTopology(manifest: ReleaseManifest): Promise<void>;
  /** Reads approved_signers at a checkpointed L2 state. */
  isSignerCheckpointed(keys: UserData): Promise<boolean>;
  waitForMessage(messageKey: string): Promise<void>;
  /** Waits until the consume transaction is checkpointed. */
  consumeSigner(keys: UserData, leafIndex: string, onSubmitted: (hash: string) => Promise<void>): Promise<string>;
  waitForSubmittedConsume(hash: string): Promise<void>;
}

export interface HostPort {
  fetchAttestation(): Promise<AttestationData>;
  probeSealed(attestation: AttestationData): Promise<void>;
}

export interface JobRecord {
  schemaVersion: 1;
  instanceId: string;
  releaseId: string;
  manifestSha256: string;
  teeAddress: string;
  phase: 'verified' | 'l1-registered' | 'l2-checkpointed' | 'admitted';
  l1?: L1Registration;
  pendingL1RegistrationHash?: string;
  pendingL1RawTransaction?: string;
  /** Written before the Aztec wallet's send, which returns the hash after broadcast. */
  l2BroadcastIntentAt?: string;
  pendingL2TransactionHash?: string;
  l2TransactionHash?: string;
  updatedAt: string;
}

export interface JobStore {
  load(instanceId: string, teeAddress: string): Promise<JobRecord | undefined>;
  save(record: JobRecord): Promise<void>;
}

export interface RegistrarInput {
  instanceId: string;
  releaseId: string;
  manifestSha256: string;
  manifest: ReleaseManifest;
}

export interface RegistrarPorts {
  host: HostPort;
  portal: PortalPort;
  token: TokenPort;
  store: JobStore;
  verify(attestation: AttestationData, manifest: ReleaseManifest): VerifiedHost;
  now?(): number;
  onPhase?(phase: 'l1' | 'l2' | 'sealed-probe', durationMs: number): void;
}

function sameKeys(a: UserData, b: UserData): boolean {
  return (['publicKeyX', 'publicKeyY', 'encPubKeyX', 'encPubKeyY'] as const)
    .every(name => a[name].equals(b[name]));
}

function assertBinding(binding: PortalBinding | undefined, host: VerifiedHost): void {
  if (!binding || !sameKeys(binding.keys, host.attestation.userData) ||
      binding.pcr0Hash.toLowerCase() !== host.pcr0Hash.toString().toLowerCase()) {
    throw new Error('Portal TEE binding differs from the attested release identity');
  }
}

/** A matching finalized binding or a journaled exact transaction permits aged recovery. */
export function canResumeL1(record: JobRecord | undefined, binding: PortalBinding | undefined,
  host: VerifiedHost, input: RegistrarInput): boolean {
  if (record && (record.releaseId !== input.releaseId || record.manifestSha256 !== input.manifestSha256)) {
    throw new Error('durable registration job belongs to a different reviewed release');
  }
  if (binding) {
    assertBinding(binding, host);
    return true;
  }
  return !!(record?.pendingL1RegistrationHash || record?.l1);
}

/** One invocation handles one host. Re-invocation re-reads both chains before any write. */
export async function registerHost(input: RegistrarInput, ports: RegistrarPorts): Promise<JobRecord> {
  const now = ports.now ?? Date.now;
  const startedAt = now();
  const attestation = await ports.host.fetchAttestation();
  const host = ports.verify(attestation, input.manifest);
  await Promise.all([ports.portal.assertTopology(input.manifest), ports.token.assertTopology(input.manifest)]);
  if (!(await ports.portal.isPcr0Approved(host.pcr0Hash.toString()))) {
    throw new Error('reviewed PCR0 is not approved by OxidePortal');
  }
  let record = await ports.store.load(input.instanceId, host.teeAddress);
  if (record && (record.releaseId !== input.releaseId || record.manifestSha256 !== input.manifestSha256)) {
    throw new Error('durable registration job belongs to a different reviewed release');
  }
  record ??= {
    schemaVersion: 1,
    instanceId: input.instanceId,
    releaseId: input.releaseId,
    manifestSha256: input.manifestSha256,
    teeAddress: host.teeAddress,
    phase: 'verified',
    updatedAt: new Date(now()).toISOString(),
  };
  await ports.store.save(record);

  const binding = await ports.portal.getBinding(host.teeAddress);
  let l1: L1Registration;
  if (binding) {
    assertBinding(binding, host);
    l1 = await ports.portal.recoverRegistration(host.teeAddress);
  } else if (record.pendingL1RegistrationHash) {
    l1 = await ports.portal.waitForSubmittedRegistration(record.pendingL1RegistrationHash, host.teeAddress,
      record.pendingL1RawTransaction);
    assertBinding(await ports.portal.getBinding(host.teeAddress), host);
  } else if (record.l1) {
    // A finalized journal without its binding on this readback is inconsistent.
    // Never sign a different L1 transaction or abandon the recorded work.
    throw new Error('durable finalized L1 registration has no Portal binding at chain readback');
  } else {
    assertRegistrationWindow(host.attestationTimeMs, now());
    await ports.portal.stageAttestation(host.attestation);
    // Another invocation may have registered while staging completed.
    const afterStaging = await ports.portal.getBinding(host.teeAddress);
    if (afterStaging) {
      assertBinding(afterStaging, host);
      l1 = await ports.portal.recoverRegistration(host.teeAddress);
    } else {
      assertRegistrationWindow(host.attestationTimeMs, now());
      const beforeSubmission: JobRecord = record;
      l1 = await ports.portal.registerTee(host.attestation, async (hash, signedTransaction) => {
        assertRegistrationWindow(host.attestationTimeMs, now());
        record = { ...beforeSubmission, pendingL1RegistrationHash: hash,
          pendingL1RawTransaction: signedTransaction,
          updatedAt: new Date(now()).toISOString() };
        await ports.store.save(record);
      });
      assertBinding(await ports.portal.getBinding(host.teeAddress), host);
    }
  }
  record = { ...record, l1, pendingL1RegistrationHash: undefined, pendingL1RawTransaction: undefined,
    phase: 'l1-registered', updatedAt: new Date(now()).toISOString() };
  await ports.store.save(record);
  ports.onPhase?.('l1', now() - startedAt);

  const l2StartedAt = now();
  if (!(await ports.token.isSignerCheckpointed(host.attestation.userData))) {
    if (record.pendingL2TransactionHash) {
      await ports.token.waitForSubmittedConsume(record.pendingL2TransactionHash);
    } else if (record.l2BroadcastIntentAt) {
      throw new Error('L2 broadcast outcome is uncertain; reconcile checkpointed signer or operator nonce before retry');
    } else {
      await ports.token.waitForMessage(l1.messageKey);
      // The message may have been consumed by an earlier attempt while we waited.
      if (!(await ports.token.isSignerCheckpointed(host.attestation.userData))) {
        record = { ...record, l2BroadcastIntentAt: new Date(now()).toISOString(),
          updatedAt: new Date(now()).toISOString() };
        await ports.store.save(record);
        const beforeSubmission: JobRecord = record;
        const l2TransactionHash = await ports.token.consumeSigner(
          host.attestation.userData, l1.leafIndex, async hash => {
            record = { ...beforeSubmission, pendingL2TransactionHash: hash, l2BroadcastIntentAt: undefined,
              updatedAt: new Date(now()).toISOString() };
            await ports.store.save(record);
          },
        );
        record = { ...record, l2TransactionHash, updatedAt: new Date(now()).toISOString() };
        await ports.store.save(record);
      }
    }
  }
  if (!(await ports.token.isSignerCheckpointed(host.attestation.userData))) {
    throw new Error('L2 signer approval is not checkpointed');
  }
  record = { ...record, l2TransactionHash: record.l2TransactionHash ?? record.pendingL2TransactionHash,
    pendingL2TransactionHash: undefined, l2BroadcastIntentAt: undefined, phase: 'l2-checkpointed',
    updatedAt: new Date(now()).toISOString() };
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
