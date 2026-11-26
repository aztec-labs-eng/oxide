import type { StateResource } from 'etherplan';

import { address, bytes32, record, requireValue, run, stringField } from './commands.js';

// What the completed deployment root holds for one unit: each resource of the unit's module instance, by its kind
// and by its name in the module, with the record that Etherplan wrote when the apply of the root completed.
export type UnitResult = Record<string, Record<string, StateResource>>;

export function unitResource(unit: UnitResult, kind: 'contract' | 'external' | 'call', name: string): StateResource {
  const resource = unit[kind]?.[name];
  requireValue(resource, `the root result has no ${kind} ${name}`);
  return resource;
}

// The creation of a contract: its transaction and block, and the hash of the runtime that the transaction left.
export type DeploymentProof = { blockNumber: string; transactionHash: string; blockHash: string; codeHash: string };

export function deploymentProof(value: unknown, name: string): DeploymentProof {
  const proof = record(value, name);
  return {
    blockNumber: stringField(proof.blockNumber, `${name}.blockNumber`, /^[1-9][0-9]*$/),
    transactionHash: stringField(proof.transactionHash, `${name}.transactionHash`, bytes32),
    blockHash: stringField(proof.blockHash, `${name}.blockHash`, bytes32),
    codeHash: stringField(proof.codeHash, `${name}.codeHash`, bytes32),
  };
}

// The creation proof of a contract of the root result. Etherplan verified the proof before it wrote the result.
export function recordedDeploymentProof(contract: StateResource, name: string): DeploymentProof {
  const proof = deploymentProof(contract.creationProof, `${name} creation proof`);
  requireValue(
    contract.creationProof!.address.toLowerCase() === contract.address.toLowerCase(),
    `${name} creation proof names another address`,
  );
  return proof;
}

// The recorded creation proof, read again on the chain. A proof enters a new record only while its block is
// canonical and the contract has the proven code.
export function liveDeploymentProof(rpc: string, contract: StateResource, name: string): DeploymentProof {
  const proof = recordedDeploymentProof(contract, name);
  const cast = (args: string[]) =>
    run('cast', [...args, '--rpc-url', rpc])
      .stdout.trim()
      .toLowerCase();
  requireValue(
    cast(['block', proof.blockNumber, '--field', 'hash']) === proof.blockHash.toLowerCase(),
    `${name} creation block is not canonical`,
  );
  requireValue(
    cast(['codehash', contract.address]) === proof.codeHash.toLowerCase(),
    `${name} code differs from its creation proof`,
  );
  return proof;
}

export type OwnerCalls = Record<string, { address: string; transactions: string[] }>;

export function parseOwnerCalls(value: unknown): OwnerCalls {
  return Object.fromEntries(
    Object.entries(record(value, 'owner calls')).map(([name, value]) => {
      const call = record(value, `owner call ${name}`);
      requireValue(Array.isArray(call.transactions), `owner call ${name} needs transaction hashes`);
      return [
        name,
        {
          address: stringField(call.address, `owner call ${name} address`, address),
          transactions: call.transactions.map(hash => stringField(hash, `owner call ${name} transaction`, bytes32)),
        },
      ];
    }),
  );
}

// Call records are available only from a settled root. Recheck ownership before publishing their receipts.
export function settledOwnerCalls(unit: UnitResult, rpc: string, owner: string): OwnerCalls {
  const checked = new Set<string>();
  for (const call of Object.values(unit.call ?? {})) {
    const target = call.address.toLowerCase();
    if (checked.has(target)) continue;
    const observed = run('cast', ['call', target, 'owner()(address)', '--rpc-url', rpc]).stdout.trim();
    requireValue(observed.toLowerCase() === owner.toLowerCase(), `owner call target ${target} owner differs`);
    checked.add(target);
  }
  return parseOwnerCalls(
    Object.fromEntries(
      Object.entries(unit.call ?? {}).map(([name, value]) => [
        name,
        { address: value.address, transactions: value.transactions },
      ]),
    ),
  );
}
