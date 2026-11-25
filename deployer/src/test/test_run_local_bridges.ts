import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { missingPrebuiltArtifacts } from '../deployment/run_local_bridges.js';

const l1Artifacts = [
  'OxidePortal.sol/OxidePortal.json',
  'PortalFactory.sol/PortalFactory.json',
  'TeeRegistry.sol/TeeRegistry.json',
  'CertManager.sol/CertManager.json',
  'NitroValidator.sol/NitroValidator.json',
  'FirstProverProofSubmitter.sol/FirstProverProofSubmitter.json',
  'ProverSubsidy.sol/ProverSubsidy.json',
  'MockCertManager.sol/MockCertManager.json',
  'MockNitroValidator.sol/MockNitroValidator.json',
  'MintableToken.sol/MintableToken.json',
  'FrozenNotesRefundVerifier.sol/HonkVerifier.json',
  'FrozenDepositsRefundVerifier.sol/HonkVerifier.json',
  'UnprocessedDepositRefundVerifier.sol/HonkVerifier.json',
];

function withTree(use: (base: string, token: string) => void): void {
  const base = mkdtempSync(path.join(tmpdir(), 'local-bridges-'));
  const token = path.join(base, 'pinned/OxideToken.json');
  const previous = process.env.L2_TOKEN_ARTIFACT;
  process.env.L2_TOKEN_ARTIFACT = token;
  try {
    use(base, token);
  } finally {
    if (previous === undefined) delete process.env.L2_TOKEN_ARTIFACT;
    else process.env.L2_TOKEN_ARTIFACT = previous;
    rmSync(base, { recursive: true, force: true });
  }
}

function write(file: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{}');
}

test('a prebuilt run names each L1 artifact and the L2 token that it reads and that is missing', () => {
  withTree((base, token) => {
    assert.deepEqual(missingPrebuiltArtifacts(base), [
      ...l1Artifacts.map(file => path.join(base, 'dist/l1_contracts/artifacts', file)),
      token,
    ]);
  });
});

test('a prebuilt run reads the L2 token from L2_TOKEN_ARTIFACT and needs nothing more when all inputs exist', () => {
  withTree((base, token) => {
    for (const file of l1Artifacts) write(path.join(base, 'dist/l1_contracts/artifacts', file));
    assert.deepEqual(missingPrebuiltArtifacts(base), [token]);
    write(token);
    assert.deepEqual(missingPrebuiltArtifacts(base), []);
  });
});
