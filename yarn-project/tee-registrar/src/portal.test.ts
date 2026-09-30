import type { AttestationData } from '@oxide/oxide-lib/attestation/attestation_data.js';
import { getCertStagingEntries } from '@oxide/oxide-lib/attestation/cabundle.js';

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Hex } from 'viem';

import { PortalAdapter } from './portal.js';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const attestation = readFileSync(path.join(packageDir, 'fixtures/nitro-attestation.cose'));
const address = `0x${'11'.repeat(20)}` as Hex;

test('staging waits for each dependent receipt, then confirms the final write once', async () => {
  const sent: string[] = [];
  const waits: { hash: Hex; confirmations: number }[] = [];
  const adapter = new PortalAdapter('http://localhost', `0x${'22'.repeat(32)}`, address, 0n,
    `0x${'33'.repeat(32)}`);
  Object.assign(adapter, {
    public: {
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'TEE_CERT_MANAGER' || functionName === 'TEE_NITRO_VALIDATOR') return address;
        if (functionName === 'verifiedAttestationLeaf') return `0x${'00'.repeat(32)}`;
        return '0x';
      },
      waitForTransactionReceipt: async ({ hash, confirmations }: { hash: Hex; confirmations: number }) => {
        waits.push({ hash, confirmations });
        return { status: 'success', logs: [] };
      },
    },
    wallet: {
      writeContract: async ({ functionName }: { functionName: string }) => {
        sent.push(functionName);
        return `0x${sent.length.toString(16).padStart(64, '0')}` as Hex;
      },
    },
  });

  await adapter.stageAttestation({ attestation, userData: {} as AttestationData['userData'] });

  assert.deepEqual(sent, [
    ...getCertStagingEntries(attestation).ca.map(() => 'verifyTeeCACert'),
    'verifyTeeClientCert', 'verifyTeeAttestationHash', 'verifyTeeAttestationSig',
  ]);
  assert.deepEqual(waits.map(wait => wait.confirmations), [...sent.map(() => 1), 12]);
  assert.equal(waits.at(-1)?.hash, waits.at(-2)?.hash);
});
