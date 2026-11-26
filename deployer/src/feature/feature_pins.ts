import { parseHcl } from 'etherplan';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { getContractAddress } from 'viem';

import { address, buildRun, bytes32, requireValue, root, run, stringField } from '../lib/commands.js';
import { featureModuleDirectory, pinVariable, readFeatureSeedFile } from './feature_seed.js';

// The runtime pins of one contract that the feature project deploys with `creation_proof_mode = "pinned_runtime"`:
// its address and runtime hash, and the address and runtime hash of each contract that its constructor creates.
export type FeaturePin = {
  address: string;
  salt: string;
  initcodeHash: string;
  codeHash: string;
  created: { getter: string; createNonce: number; address: string; codeHash: string }[];
};
export type FeaturePins = Record<string, FeaturePin>;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

const same = (a: unknown, b: unknown) => String(a).toLowerCase() === String(b).toLowerCase();

// Fresh root bindings use a temporary fork. No transaction is sent to forkUrl.
export async function withPinFork<T>(forkUrl: string | undefined, measure: (rpc: string) => Promise<T>): Promise<T> {
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--port', String(port), '--silent', ...(forkUrl ? ['--fork-url', forkUrl] : [])], {
    stdio: 'ignore',
  });
  let startError: Error | undefined;
  anvil.once('error', error => {
    startError = error;
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 300 && !ready; attempt++) {
      if (startError) throw startError;
      ready = run('cast', ['chain-id', '--rpc-url', rpc], { allowFailure: true }).status === 0;
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    requireValue(ready, 'local Anvil chain did not start');
    return await measure(rpc);
  } finally {
    anvil.kill();
  }
}

// Read the existing FeaturePins format from an actual local deployment, including each constructor-created child.
export function readFeaturePin(
  rpc: string,
  parent: Pick<FeaturePin, 'address' | 'salt' | 'initcodeHash'>,
  created: { getter: string; createNonce: number }[],
): FeaturePin {
  const cast = (args: string[]) => run('cast', [...args, '--rpc-url', rpc]).stdout.trim();
  const codeHash = (at: string) => {
    requireValue(cast(['code', at]) !== '0x', `pin target ${at} has no code`);
    return stringField(cast(['codehash', at]), `${at} code hash`, bytes32);
  };
  return {
    ...parent,
    codeHash: codeHash(parent.address),
    created: created.map(({ getter, createNonce }) => {
      const child = stringField(cast(['call', parent.address, `${getter}()(address)`]), getter, address);
      requireValue(
        same(child, getContractAddress({ from: parent.address as `0x${string}`, nonce: BigInt(createNonce) })),
        `${parent.address}.${getter}() is not the contract its constructor created with nonce ${createNonce}`,
      );
      return { getter, createNonce, address: child.toLowerCase(), codeHash: codeHash(child) };
    }),
  };
}

// The Etherplan variables that carry the pins into the feature project.
export function pinVariables(pins: FeaturePins): Record<string, string> {
  return Object.fromEntries(
    Object.entries(pins).flatMap(([id, pin]) => [
      [pinVariable(id), pin.codeHash],
      ...pin.created.map(child => [pinVariable(id, child.getter), child.codeHash]),
    ]),
  );
}

// build_feature_l1_contracts ENVIRONMENT FEATURE_ID...: build the selected modules without published bridge records.
export function buildFeatureL1Contracts(args: string[]): void {
  const [environment, ...ids] = args;
  requireValue(environment && ids.length > 0, 'usage: build_feature_l1_contracts ENVIRONMENT FEATURE_ID...');
  const sources = new Set<string>();
  for (const id of ids) {
    const { project } = readFeatureSeedFile(environment, id);
    const file = path.join(featureModuleDirectory(project), 'main.ethp');
    for (const block of parseHcl(file, readFileSync(file, 'utf8')).blocks.filter(
      item => item.type === 'resource' && item.labels[0] === 'contract',
    )) {
      const source = block.body.attributes.get('source')?.value;
      requireValue(
        source?.kind === 'literal' &&
          typeof source.value === 'string' &&
          /^src\/[A-Za-z0-9_/.-]+\.sol$/.test(source.value),
        `every feature contract needs an L1 source: ${project}`,
      );
      sources.add(source.value);
    }
  }
  requireValue(sources.size > 0, 'the selected feature modules deploy no contract');
  buildRun('aztec-forge', ['build', '--sizes', ...sources], path.join(root, 'l1-contracts'));
}
