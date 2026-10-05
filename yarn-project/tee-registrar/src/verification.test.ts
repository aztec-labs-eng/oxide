import { verifyNitroAttestation } from '@oxide/oxide-lib/attestation/nitro_attestation/verify_nitro_attestation.js';

import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';

import { assertRegistrationWindow, checkedNitroRoot, NITRO_ROOT_CERT_KECCAK, NITRO_ROOT_SHA256, parseHostRelease } from './verification.js';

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
  const bridgeId = 'brg-sky-v3';
  const digest = 'a'.repeat(64);
  const bridgeSha = 'b'.repeat(64);
  const host = {
    environment: 'dev',
    hostReleaseId: 'enc-001-001',
    sourceCommit: 'c'.repeat(40),
    eif: { path: `${prefix}artifacts/host/eif/${digest}/oxide.eif`, sha256: digest },
    requires: { bridge: {
      kind: 'bridge', id: bridgeId, pin: 'identity', anchorSha256: 'd'.repeat(64),
      ref: { path: `${prefix}deployments/bridge/${bridgeId}/${bridgeSha}.json`, sha256: bridgeSha },
    } },
    measurements: { PCR0: 'a'.repeat(96), PCR1: 'b'.repeat(96), PCR2: 'c'.repeat(96) },
    bridgeContext: {
      PORTAL_ADDRESS: `0x${'1'.repeat(40)}`, L1_CHAIN_ID: '1',
      L2_TOKEN_ADDRESS: `0x${'2'.repeat(64)}`, ROLLUP_VERSION: '0',
    },
  };
  const raw = Buffer.from(JSON.stringify(host));
  const sha = createHash('sha256').update(raw).digest('hex');
  assert.deepEqual(parseHostRelease(raw, sha, 'dev', prefix), host);
  assert.throws(() => parseHostRelease(raw, sha, 'dev', 'oxide-poc/dev/'), /EIF path/);
  const longId = 'b'.repeat(33);
  const longHost = { ...host, requires: { bridge: {
    ...host.requires.bridge,
    id: longId,
    ref: { path: `${prefix}deployments/bridge/${longId}/${bridgeSha}.json`, sha256: bridgeSha },
  } } };
  const longRaw = Buffer.from(JSON.stringify(longHost));
  const longSha = createHash('sha256').update(longRaw).digest('hex');
  assert.throws(() => parseHostRelease(longRaw, longSha, 'dev', prefix), /invalid host bridge reference/);
});
