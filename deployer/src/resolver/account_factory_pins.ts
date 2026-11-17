import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { type Hex, getContractAddress, keccak256, stringToBytes } from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';

// Etherplan's bundled atomic CREATE2 factory; Anvil predeploys the same runtime at the same address.
export const create2Factory = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

// The address of a contract that Etherplan deploys with `salt = derive` in a project with this mixer.
export function derivedAddress(mixer: string, code: Hex): string {
  return getContractAddress({
    opcode: 'CREATE2',
    from: create2Factory,
    salt: keccak256(stringToBytes(mixer)),
    bytecode: code,
  }).toLowerCase();
}
const create2FactoryCodeHash = '0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989';
// Anvil's first well-known development account; it signs only on the throwaway local chain.
export const anvilKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const artifact = 'dist/l1_name_registration/artifacts/OxideAccountFactory.sol/OxideAccountFactory.json';

export type AccountFactoryPins = {
  chainId: number;
  mixer: string;
  salt: string;
  initcodeHash: string;
  factory: string;
  implementation: string;
  accountFactoryCodeHash: string;
  accountImplementationCodeHash: string;
};

// An account factory that an accounts seed adopts. The seed pins its code; publish reads its implementation live.
export type AdoptedAccountFactory = {
  chainId: number;
  adopted: true;
  factory: string;
  accountFactoryCodeHash: string;
  accountImplementationCodeHash: string;
};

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

export function cast(args: string[]): string {
  return run('cast', args).stdout.trim();
}

export function lastWord(text: string): string {
  return text.split(/\s+/).at(-1)!;
}

// Runs `use` against a throwaway Anvil chain with `chainId`, whose CREATE2 factory is Etherplan's.
export async function withLocalChain<T>(chainId: number, use: (rpc: string) => T | Promise<T>): Promise<T> {
  requireValue(Number.isSafeInteger(chainId) && chainId > 0, 'invalid chain ID');
  const port = await freePort();
  const rpc = `http://127.0.0.1:${port}`;
  const anvil = spawn('anvil', ['--chain-id', String(chainId), '--port', String(port), '--silent'], {
    stdio: 'ignore',
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100 && !ready; attempt++) {
      ready = run('cast', ['chain-id', '--rpc-url', rpc], { allowFailure: true }).stdout.trim() === String(chainId);
      if (!ready) await new Promise(resolve => setTimeout(resolve, 100));
    }
    requireValue(ready, 'local Anvil chain did not start');
    requireValue(
      cast(['codehash', create2Factory, '--rpc-url', rpc]) === create2FactoryCodeHash,
      'local CREATE2 factory differs from the Etherplan factory',
    );
    return await use(rpc);
  } finally {
    anvil.kill();
  }
}

// The factory's constructor creates its OxideAccount implementation, whose immutables hold its own address and
// chain ID. Deploying the built initcode through the same CREATE2 factory and salt on a local chain with the target
// chain ID yields the exact parent and child runtimes that Etherplan pins before signing.
export async function computeAccountFactoryPins(chainId: number, mixer: string): Promise<AccountFactoryPins> {
  requireValue(Number.isSafeInteger(chainId) && chainId > 0, 'invalid chain ID');
  requireValue(/^[!-~]+$/.test(mixer), 'invalid Etherplan mixer');
  const compiled = record(
    parseJson(readFileSync(path.join(root, artifact)), 'account factory artifact'),
    'account factory artifact',
  );
  const initcode = stringField(
    record(compiled.bytecode, 'account factory bytecode').object,
    'account factory initcode',
    /^0x([0-9a-fA-F]{2})+$/,
  );
  return withLocalChain(chainId, rpc => {
    const salt = stringField(cast(['keccak', mixer]), 'derived salt', bytes32);
    const factory = derivedAddress(mixer, initcode as Hex);
    cast(['send', create2Factory, salt + initcode.slice(2), '--rpc-url', rpc, '--private-key', anvilKey]);
    const implementation = stringField(
      cast(['call', factory, 'implementation()(address)', '--rpc-url', rpc]),
      'account implementation',
      address,
    );
    requireValue(
      implementation.toLowerCase() === lastWord(cast(['compute-address', factory, '--nonce', '1'])).toLowerCase(),
      'account implementation is not the first contract the factory created',
    );
    return {
      chainId,
      mixer,
      salt,
      initcodeHash: stringField(cast(['keccak', initcode]), 'initcode hash', bytes32),
      factory,
      implementation,
      accountFactoryCodeHash: stringField(cast(['codehash', factory, '--rpc-url', rpc]), 'factory code hash', bytes32),
      accountImplementationCodeHash: stringField(
        cast(['codehash', implementation, '--rpc-url', rpc]),
        'implementation code hash',
        bytes32,
      ),
    };
  });
}

// Requires the saved accounts plan to deploy the account factory exactly where, and as, the pins expect. An adopted
// factory must keep its address and is never deployed.
export function requirePlanMatchesPins(
  plan: Record<string, unknown>,
  pins: AccountFactoryPins | AdoptedAccountFactory,
): void {
  requireValue(Array.isArray(plan.resources), 'Etherplan plan has no resource list');
  const resource = plan.resources
    .map(value => record(value, 'planned resource'))
    .find(value => value.id === 'contract:accountFactory');
  requireValue(resource, 'accounts plan omits contract:accountFactory');
  const created = Array.isArray(resource.createdCode)
    ? resource.createdCode.map(value => record(value, 'created code'))
    : [];
  const same = (value: unknown, expected: string) => String(value).toLowerCase() === expected.toLowerCase();
  requireValue(same(resource.address, pins.factory), 'accounts plan places the account factory elsewhere');
  if ('adopted' in pins) {
    requireValue(resource.action !== 'deploy', 'accounts plan deploys the adopted account factory');
    return;
  }
  if (resource.action !== 'deploy') return;
  requireValue(
    resource.creationProofMode === 'pinned-runtime' &&
      same(resource.salt, pins.salt) &&
      same(resource.initcodeHash, pins.initcodeHash) &&
      same(resource.expectedCodeHash, pins.accountFactoryCodeHash) &&
      created.length === 1 &&
      created[0]!.getter === 'implementation' &&
      created[0]!.createNonce === 1 &&
      same(created[0]!.address, pins.implementation) &&
      same(created[0]!.codeHash, pins.accountImplementationCodeHash),
    'accounts plan differs from the computed account factory pins',
  );
}
