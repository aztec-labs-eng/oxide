import { Buffer32 } from '@aztec-labs/foundation/buffer';

import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { hashPcr0 } from '@oxide/oxide-lib/attestation/pcr0.js';
import { ethAddressFromSecpPublicKey } from '@oxide/oxide-lib/attestation/user_data.js';
import { verifyTeeAttestation } from '@oxide/oxide-lib/attestation/verify_tee_attestation.js';

import { X509Certificate, createHash } from 'node:crypto';

export interface HostRelease {
  environment: string;
  hostReleaseId: string;
  // A release imported from the public TEE registry names the TeeRegistry it was published for. A release built here
  // names none: the fleet's bridge factory names the TeeRegistry.
  publicRelease?: {
    manifest: { path: string; sha256: string };
    teeRegistry: { l1ChainId: number; address: string; rollupVersion: string };
  };
  sourceCommit: string;
  eif: { path: string; sha256: string };
  measurements: { PCR0: string; PCR1: string; PCR2: string };
}

export interface VerifiedHost {
  teeAddress: string;
  pcr0Hash: Buffer32;
  attestation: AttestationData;
  attestationTimeMs: number;
}

// Admission checks the certificate chain at wall-clock time, because L1
// registration needs an unexpired leaf. The enclave serves its boot attestation
// for life, and that leaf expires about 3 hours after boot, so an admitted host
// is checked at the attestation's own timestamp. Its liveness rests on the
// identity fingerprint and the sealed probe.
export type CertificateCheck = 'admission' | 'admitted';

// AWS Nitro Enclaves Root G1, commercial partition. The PEM is vendored beside
// this package; this fingerprint is published by AWS independently of the host.
export const NITRO_ROOT_SHA256 = '641a0321a3e244efe456463195d606317ed7cdcc3c1756e09893f3c68f79bb5b';
export const NITRO_ROOT_CERT_KECCAK = '0x311d96fcd5c5e0ccf72ef548e2ea7d4c0cd53ad7c4cc49e67471aed41d61f185';
// TeeRegistry.TEE_ATTESTATION_MAX_AGE.
export const REGISTRY_MAX_ATTESTATION_AGE_MS = 60 * 60 * 1000;
export const REGISTRATION_MARGIN_MS = 10 * 60 * 1000;
export const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;

export class RegistrationWindowExpired extends Error {
  constructor(readonly deadlineMs: number) {
    super('attestation is too old for a safe L1 registration attempt');
    this.name = 'RegistrationWindowExpired';
  }
}

export function registrationDeadline(attestationTimeMs: number): number {
  return attestationTimeMs + REGISTRY_MAX_ATTESTATION_AGE_MS - REGISTRATION_MARGIN_MS;
}

function requireMatch(value: unknown, pattern: RegExp, label: string): asserts value is string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`invalid ${label}`);
}

// The deployment environment this process serves, from the container environment.
export function deploymentEnvironment(value = process.env.OXIDE_ENVIRONMENT): string {
  requireMatch(value, /^[a-z][a-z0-9-]*$/, 'OXIDE_ENVIRONMENT');
  return value;
}

export function parseHostRelease(
  raw: Buffer,
  expectedSha256: string,
  environment: string,
  catalogPrefix: string,
): HostRelease {
  requireMatch(catalogPrefix, /^[A-Za-z0-9/._-]+\/$/, 'catalog prefix');
  if (catalogPrefix.includes('..')) throw new Error('invalid catalog prefix');
  requireMatch(expectedSha256, /^[a-f0-9]{64}$/, 'reviewed host release SHA256');
  if (createHash('sha256').update(raw).digest('hex') !== expectedSha256) {
    throw new Error('host release differs from the reviewed SHA256');
  }
  const hostRelease: HostRelease = JSON.parse(raw.toString('utf8'));
  if (hostRelease.environment !== environment) {
    throw new Error('host release belongs to another environment');
  }
  requireMatch(hostRelease.hostReleaseId, /^enc-[a-z0-9-]{1,27}$/, 'host release ID');
  requireMatch(hostRelease.sourceCommit, /^[a-f0-9]{40}$/, 'source commit');
  requireMatch(hostRelease.eif?.sha256, /^[a-f0-9]{64}$/, 'EIF SHA256');
  if (hostRelease.eif.path !== `${catalogPrefix}artifacts/host/eif/${hostRelease.eif.sha256}/oxide.eif`) {
    throw new Error('host EIF path is not content addressed');
  }
  // An enclave built for one bridge cannot serve the bridge each request names.
  const legacy = hostRelease as unknown as Record<string, unknown>;
  if (legacy.requires !== undefined || legacy.bridgeContext !== undefined) {
    throw new Error('host release was built for one bridge');
  }
  const imported = hostRelease.publicRelease;
  if (imported !== undefined) {
    requireMatch(imported.manifest?.sha256, /^[a-f0-9]{64}$/, 'public release SHA256');
    requireMatch(imported.teeRegistry?.address, /^0x[0-9a-fA-F]{40}$/, 'public release TeeRegistry');
    if (
      imported.manifest.path !== `tee/v1/releases/${imported.manifest.sha256}.json` ||
      !Number.isSafeInteger(imported.teeRegistry.l1ChainId)
    ) {
      throw new Error('invalid public release');
    }
  }
  for (const name of ['PCR0', 'PCR1', 'PCR2'] as const) {
    requireMatch(hostRelease.measurements?.[name], /^[0-9a-fA-F]{96}$/, name);
  }
  return hostRelease;
}

export function checkedNitroRoot(pem: Buffer): Buffer {
  const cert = new X509Certificate(pem);
  const fingerprint = createHash('sha256').update(cert.raw).digest('hex');
  if (fingerprint !== NITRO_ROOT_SHA256) throw new Error('Nitro root certificate fingerprint mismatch');
  return pem;
}

export function assertRegistrationWindow(attestationTimeMs: number, nowMs = Date.now()): void {
  assertAttestationTimestamp(attestationTimeMs, nowMs);
  if (nowMs > registrationDeadline(attestationTimeMs))
    throw new RegistrationWindowExpired(registrationDeadline(attestationTimeMs));
}

export function assertAttestationTimestamp(attestationTimeMs: number, nowMs = Date.now()): void {
  if (!Number.isSafeInteger(attestationTimeMs)) throw new Error('attestation has no valid timestamp');
  if (attestationTimeMs > nowMs + MAX_CLOCK_SKEW_MS) throw new Error('attestation timestamp is in the future');
}

export function verifyHostAttestation(
  attestation: AttestationData,
  hostRelease: HostRelease,
  trustedRoot: Buffer,
  check: CertificateCheck = 'admission',
  nowMs = Date.now(),
): VerifiedHost {
  checkedNitroRoot(trustedRoot);
  const parsed = verifyTeeAttestation({
    attestationDocument: attestation.attestation,
    trustedRootCertificates: [trustedRoot],
    userData: attestation.userData,
    // Without `now`, the chain is validated at the attestation timestamp.
    now: check === 'admission' ? new Date(nowMs) : undefined,
  });
  for (const [name, actual] of [
    ['PCR0', parsed.pcr0],
    ['PCR1', parsed.pcr1],
    ['PCR2', parsed.pcr2],
  ] as const) {
    if (actual.toString('hex').toLowerCase() !== hostRelease.measurements[name].toLowerCase()) {
      throw new Error(`attestation ${name} differs from reviewed host release`);
    }
  }
  const timestamp = Number(parsed.timestamp);
  assertAttestationTimestamp(timestamp, nowMs);
  return {
    teeAddress: ethAddressFromSecpPublicKey({
      x: attestation.userData.publicKeyX,
      y: attestation.userData.publicKeyY,
    }).toString(),
    pcr0Hash: hashPcr0(parsed.pcr0),
    attestation,
    attestationTimeMs: timestamp,
  };
}
