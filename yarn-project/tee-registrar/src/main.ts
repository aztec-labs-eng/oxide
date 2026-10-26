import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { Address, Hex } from 'viem';

import { FileJobStore } from './file_store.js';
import { L2MessageAdapter } from './l2.js';
import { registerHost } from './registrar.js';
import { fetchBootAttestation, probeSealedAttestation } from './rpc.js';
import { TeeRegistryAdapter } from './tee_registry.js';
import { checkedNitroRoot, deploymentEnvironment, parseHostRelease, verifyHostAttestation } from './verification.js';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'host-release': { type: 'string' },
      'host-release-sha256': { type: 'string' },
      'release-id': { type: 'string' },
      'instance-id': { type: 'string' },
      'host-url': { type: 'string' },
      'jobs-dir': { type: 'string' },
      'tee-registry': { type: 'string' },
      'tee-registry-deployment-block': { type: 'string' },
      'tee-registry-code-hash': { type: 'string' },
      'l1-chain-id': { type: 'string' },
      'rollup-version': { type: 'string' },
    },
    strict: true,
  });
  const required = (name: keyof typeof values): string => {
    const value = values[name];
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  const hostReleaseSha256 = required('host-release-sha256');
  const hostRelease = parseHostRelease(
    readFileSync(required('host-release')),
    hostReleaseSha256,
    deploymentEnvironment(),
    requiredEnv('OXIDE_CATALOG_PREFIX'),
  );
  const releaseId = required('release-id');
  if (!/^[a-z0-9][a-z0-9-]{2,30}$/.test(releaseId)) throw new Error('invalid release ID');
  const instanceId = required('instance-id');
  if (!/^i-[0-9a-f]+$/.test(instanceId)) throw new Error('invalid EC2 instance ID');
  const hostUrl = new URL(required('host-url'));
  if (hostUrl.protocol !== 'http:' || hostUrl.pathname !== '/rpc') {
    throw new Error('host URL must be the private HTTP /rpc endpoint');
  }
  const rootPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../certs/aws-nitro-root-g1.pem');
  const trustedRoot = checkedNitroRoot(readFileSync(rootPath));
  const address = required('tee-registry');
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error('invalid TeeRegistry address');
  const deploymentBlock = required('tee-registry-deployment-block');
  if (!/^[1-9][0-9]*$/.test(deploymentBlock)) throw new Error('invalid TeeRegistry deployment block');
  const codeHash = required('tee-registry-code-hash');
  if (!/^0x[0-9a-fA-F]{64}$/.test(codeHash)) throw new Error('invalid TeeRegistry code hash');
  const l1ChainId = Number(required('l1-chain-id'));
  if (!Number.isSafeInteger(l1ChainId) || l1ChainId <= 0) throw new Error('invalid L1 chain ID');
  const rollupVersion = required('rollup-version');
  if (!/^(0|[1-9][0-9]*)$/.test(rollupVersion)) throw new Error('invalid rollup version');
  const registry = new TeeRegistryAdapter(requiredEnv('L1_RPC_URL'), requiredEnv('L1_PRIVATE_KEY') as Hex, {
    address: address.toLowerCase() as Address,
    deploymentBlock: BigInt(deploymentBlock),
    codeHash: codeHash.toLowerCase() as Hex,
    l1ChainId,
    rollupVersion,
  });
  const l2 = new L2MessageAdapter(requiredEnv('AZTEC_NODE_URL'), l1ChainId, rollupVersion);
  const decision = await registerHost(
    { instanceId, releaseId, hostReleaseSha256, hostRelease },
    {
      host: {
        fetchAttestation: () => fetchBootAttestation(hostUrl.toString()),
        probeSealed: attestation => probeSealedAttestation(hostUrl.toString(), attestation),
      },
      registry,
      l2,
      store: new FileJobStore(required('jobs-dir')),
      verify: attestation => verifyHostAttestation(attestation, hostRelease, trustedRoot),
    },
  );
  console.log(
    JSON.stringify({
      instanceId: decision.instanceId,
      releaseId: decision.releaseId,
      teeAddress: decision.teeAddress,
      phase: decision.phase,
      l1TransactionHash: decision.l1?.transactionHash,
      l1MessageKey: decision.l1?.messageKey,
    }),
  );
}

main().catch(error => {
  console.error(`tee-registrar: ${(error as Error).message}`);
  process.exitCode = 1;
});
