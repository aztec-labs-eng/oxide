import { verifyNitroAttestation } from '@oxide/oxide-lib/attestation/nitro_attestation/verify_nitro_attestation.js';

import assert from 'node:assert/strict';
import { X509Certificate, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';

import {
  NITRO_ROOT_CERT_KECCAK,
  NITRO_ROOT_SHA256,
  assertRegistrationWindow,
  checkedNitroRoot,
  parseHostRelease,
} from './verification.js';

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

test('host release paths follow the configured catalog prefix', () => {
  const prefix = 'releases/dev/';
  const digest = 'a'.repeat(64);
  const host = {
    environment: 'dev',
    hostReleaseId: 'enc-001-001',
    sourceCommit: 'c'.repeat(40),
    eif: { path: `${prefix}artifacts/host/eif/${digest}/oxide.eif`, sha256: digest },
    measurements: { PCR0: 'a'.repeat(96), PCR1: 'b'.repeat(96), PCR2: 'c'.repeat(96) },
  };
  const parse = (value: unknown, catalogPrefix = prefix) => {
    const raw = Buffer.from(JSON.stringify(value));
    return parseHostRelease(raw, createHash('sha256').update(raw).digest('hex'), 'dev', catalogPrefix);
  };
  assert.deepEqual(parse(host), host);
  assert.throws(() => parse(host, 'oxide-poc/dev/'), /EIF path/);
  // An enclave built for one bridge cannot serve the bridge each request names.
  assert.throws(() => parse({ ...host, bridgeContext: {} }), /built for one bridge/);
  assert.throws(() => parse({ ...host, requires: {} }), /built for one bridge/);
});

test('an imported host release names its public release and TeeRegistry', () => {
  const prefix = 'skyportal/prod/';
  const digest = 'a'.repeat(64);
  const host = {
    environment: 'sky-prod',
    hostReleaseId: 'enc-001-002',
    sourceCommit: 'c'.repeat(40),
    eif: { path: `${prefix}artifacts/host/eif/${digest}/oxide.eif`, sha256: digest },
    publicRelease: {
      manifest: { path: `tee/v1/releases/${'e'.repeat(64)}.json`, sha256: 'e'.repeat(64) },
      teeRegistry: {
        l1ChainId: 1,
        address: `0x${'7'.repeat(40)}`,
        rollupVersion: '0',
        deployment: { blockNumber: '26135579', codeHash: `0x${'f'.repeat(64)}` },
      },
      hostSourceCommit: 'd'.repeat(40),
    },
    measurements: { PCR0: 'a'.repeat(96), PCR1: 'b'.repeat(96), PCR2: 'c'.repeat(96) },
  };
  const parse = (value: unknown) => {
    const raw = Buffer.from(JSON.stringify(value));
    return parseHostRelease(raw, createHash('sha256').update(raw).digest('hex'), 'sky-prod', prefix);
  };
  assert.deepEqual(parse(host), host);
  assert.throws(
    () => parse({ ...host, publicRelease: { ...host.publicRelease, manifest: { path: 'elsewhere', sha256: digest } } }),
    /invalid public release/,
  );
  assert.throws(
    () => parse({ ...host, publicRelease: { ...host.publicRelease, teeRegistry: { l1ChainId: 1 } } }),
    /public release TeeRegistry/,
  );
});
