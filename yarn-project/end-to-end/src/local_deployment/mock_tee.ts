import { startEnclave } from '@oxide/tee-enclave/start.js';

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { LOCAL_DEV_PCR0, type TestCertChain, signCoseAttestation } from '../test_utils/tee/gen_test_attestation.js';
import { DATA, ROOT, rpc } from './config.js';

const chain = JSON.parse(
  readFileSync(path.join(process.env.OXIDE_LOCAL_DATA_DIR ?? DATA, 'tee-chain.json'), 'utf8'),
  (_key, value: unknown) => {
    const buffer = value as { type?: string; data?: number[] } | null;
    return buffer?.type === 'Buffer' && buffer.data ? Buffer.from(buffer.data) : value;
  },
) as TestCertChain;

await startEnclave({
  attest: async userData => {
    const block = (await rpc(process.env.OXIDE_LOCAL_L1_RPC!, 'eth_getBlockByNumber', ['latest', false])) as {
      timestamp: string;
    };
    return signCoseAttestation(chain, {
      pcr0: LOCAL_DEV_PCR0,
      userData,
      timestampMillis: Number(BigInt(block.timestamp)) * 1000,
    });
  },
});
const proxy = spawn(process.execPath, [path.join(ROOT, 'yarn-project/tee-proxy/dest/proxy.js')], { stdio: 'inherit' });
proxy.once('exit', code => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    proxy.kill(signal);
    process.exit(0);
  });
}
