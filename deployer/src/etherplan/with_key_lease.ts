import { acquireLeases, acquireLock, createAwsBackend, deploymentScope } from 'etherplan';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Address } from 'viem';

import { address, parseJson, record, requireValue, run, stringField } from '../lib/commands.js';
import { deployEnvironment } from '../lib/environment.js';

export type SignerLease = { assertHeld(): Promise<void> };

// The shared signer lease also protects the explicitly permitted operations funder.
export async function withSignerLease<T>(
  project: string,
  workspace: string,
  signerArg: string,
  work: (lease: SignerLease) => Promise<T>,
): Promise<T> {
  const signer = stringField(signerArg, 'signer', address) as Address;
  const backendFile = run('bash', [
    'deployer/bash/etherplan/etherplan_backend_config.sh',
    project,
    workspace,
  ]).stdout.trim();
  const { chain } = deployEnvironment();
  const acquire = async () => {
    if (!backendFile) {
      // Match Etherplan's local signer scope without creating a synthetic journal entry.
      const identity = `${chain.chainId}/${chain.genesisHash.toLowerCase()}/${signer.toLowerCase()}`;
      const directory =
        process.env.ETHERPLAN_TEST_SIGNER_COORDINATION_ROOT ?? path.join(os.homedir(), '.etherplan/local-signers');
      const file = path.join(directory, `${createHash('sha256').update(identity).digest('hex')}.json.lock`);
      return acquireLock(file, { planHash: null });
    }
    const config = record(parseJson(readFileSync(backendFile), 'Etherplan backend'), 'Etherplan backend');
    const backend = createAwsBackend({
      tableName: stringField(config.tableName, 'tableName'),
      bucket: stringField(config.bucket, 'bucket'),
      kmsKeyId: stringField(config.kmsKeyId, 'kmsKeyId'),
    });
    const scope = deploymentScope(
      { ...record(config.scope, 'scope'), project: `external-${project.replaceAll('/', '-')}` },
      { id: chain.chainId, genesisHash: chain.genesisHash as `0x${string}` },
    );
    return acquireLeases({
      lockProvider: backend.lockProvider,
      scope,
      addresses: [signer],
      planHash: undefined,
      principal: 'oxide-external-sender',
    });
  };
  const deadline = Date.now() + 3_600_000;
  let lease;
  for (;;) {
    try {
      lease = await acquire();
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== 'state-locked' || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
  try {
    await lease.assertHeld();
    const result = await work(lease);
    await lease.assertHeld();
    return result;
  } finally {
    await lease.release();
  }
}

export async function withKeyLease(args: string[]): Promise<void> {
  const [project, workspace, signer, command, ...parameters] = args;
  requireValue(
    project && workspace && signer && command,
    'usage: with_key_lease PROJECT WORKSPACE SIGNER COMMAND [ARG...]',
  );
  await withSignerLease(project, workspace, signer, async lease => {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, parameters, { stdio: 'inherit' });
      let failed = false;
      const timer = setInterval(() => {
        void lease.assertHeld().catch(() => {
          failed = true;
          child.kill('SIGKILL');
        });
      }, 1000);
      child.once('error', () => {
        clearInterval(timer);
        reject(new Error('External L1 command could not start'));
      });
      child.once('exit', code => {
        clearInterval(timer);
        if (code === 0 && !failed) resolve();
        else reject(new Error(failed ? 'External L1 sender lost its lease' : 'External L1 command failed'));
      });
    });
  });
}
