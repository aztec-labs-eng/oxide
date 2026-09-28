import { verifyNitroAttestation } from '@oxide/oxide-lib/attestation/nitro_attestation/verify_nitro_attestation.js';

import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';

import { assertRegistrationWindow, checkedNitroRoot, NITRO_ROOT_CERT_KECCAK, NITRO_ROOT_SHA256 } from './verification.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = readFileSync(path.join(packageDir, 'certs/aws-nitro-root-g1.pem'));
const document = readFileSync(path.join(packageDir, 'fixtures/nitro-attestation.cose'));

test('bundled AWS root verifies a real Nitro signature and exposes all three PCRs', () => {
  assert.equal(NITRO_ROOT_SHA256.length, 64);
  checkedNitroRoot(root);
  assert.equal(keccak256(`0x${new X509Certificate(root).raw.toString('hex')}`), NITRO_ROOT_CERT_KECCAK);
  const parsed = verifyNitroAttestation({
    attestationDocument: document,
    trustedRootCertificates: [root],
  });
  assert.equal(parsed.pcr0.length, 48);
  assert.equal(parsed.pcr1.length, 48);
  assert.equal(parsed.pcr2.length, 48);
  assert.notEqual(parsed.pcr0.toString('hex'), parsed.pcr1.toString('hex'));
});

test('registration rejects an attestation without sufficient time left', () => {
  const now = 2_000_000_000_000;
  assert.doesNotThrow(() => assertRegistrationWindow(now - 30 * 60 * 1000, now));
  assert.throws(() => assertRegistrationWindow(now - 55 * 60 * 1000, now), /too old/);
  assert.throws(() => assertRegistrationWindow(now + 5 * 60 * 1000, now), /future/);
});
