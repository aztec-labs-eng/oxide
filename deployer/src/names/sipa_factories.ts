import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Hex, concatHex, encodeAbiParameters, keccak256, stringToBytes } from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, stringField } from '../lib/commands.js';
import {
  anvilKey,
  cast,
  create2Factory,
  derivedAddress,
  lastWord,
  withLocalChain,
} from '../resolver/account_factory_pins.js';

// The SIPA types by their seed names, and the name-core contract that is the factory of each. A factory deploys one
// implementation in its constructor, so a new implementation is a new factory. Every SIPA address commits to its
// factory. Each factory pins its forwarding table, and the table keys the fees of a row by factory.
export const sipaFactoryContracts = {
  deposit: 'depositSIPAFactory',
  registration: 'registrationSIPAFactory',
  add_passkey: 'addPasskeySIPAFactory',
} as const;
export type SipaType = keyof typeof sipaFactoryContracts;
export const sipaTypes = Object.keys(sipaFactoryContracts) as SipaType[];
export type SipaFactories = Record<SipaType, string>;

// The implementation that each factory creates, by the name that name-core records it under.
export const sipaImplementationContracts = {
  deposit: 'depositSIPA',
  registration: 'registrationSIPA',
  add_passkey: 'addPasskeySIPA',
} as const satisfies Record<SipaType, string>;

const factoryArtifacts: Record<SipaType, string> = {
  deposit: 'dist/l1_stealth_deposit/artifacts/DepositSIPAFactory.sol/DepositSIPAFactory.json',
  registration: 'dist/l1_name_registration/artifacts/RegistrationSIPAFactory.sol/RegistrationSIPAFactory.json',
  add_passkey: 'dist/l1_name_registration/artifacts/AddPasskeySIPAFactory.sol/AddPasskeySIPAFactory.json',
};
const namePortalArtifact = 'dist/l1_name_registration/artifacts/NamePortal.sol/NamePortal.json';

function initcode(artifact: string, addresses: string[]): Hex {
  const compiled = record(parseJson(readFileSync(path.join(root, artifact)), artifact), artifact);
  const bytecode = record(compiled.bytecode, `${artifact} bytecode`);
  requireValue(Object.keys(record(bytecode.linkReferences ?? {}, 'link references')).length === 0, `${artifact} needs libraries`);
  const code = stringField(bytecode.object, `${artifact} initcode`, /^0x([0-9a-fA-F]{2})+$/) as Hex;
  // viem rejects a mixed-case address whose checksum is wrong, so pass addresses in lowercase.
  return concatHex([
    code,
    encodeAbiParameters(
      addresses.map(() => ({ type: 'address' })),
      addresses.map(at => at.toLowerCase()),
    ),
  ]);
}

// The NamePortal that name-core deploys. AddPasskeySIPAFactory takes it as a constructor input.
export function predictNamePortal(mixer: string, nameRegistry: string, aztecRegistry: string, accountFactory: string): string {
  return derivedAddress(mixer, initcode(namePortalArtifact, [nameRegistry, aztecRegistry, accountFactory]));
}

export type SipaFactoryInputs = { nameRegistry: string; accountFactory: string; namePortal: string; forwardingTable: string };

function factoryInitcodes(inputs: SipaFactoryInputs): Record<SipaType, Hex> {
  const table = inputs.forwardingTable;
  return {
    deposit: initcode(factoryArtifacts.deposit, [table]),
    registration: initcode(factoryArtifacts.registration, [inputs.nameRegistry, table]),
    add_passkey: initcode(factoryArtifacts.add_passkey, [inputs.accountFactory, inputs.nameRegistry, inputs.namePortal, table]),
  };
}

export type SipaFactoryPin = {
  factory: string;
  implementation: string;
  factoryCodeHash: string;
  implementationCodeHash: string;
};
export type SipaFactoryPins = Record<SipaType, SipaFactoryPin>;

// Each factory creates its implementation in its constructor, so Etherplan pins both runtimes before signing.
// Deploying the built initcode through the same CREATE2 factory and salt on a local chain yields them. The
// constructors do not call the forwarding table, so the local chain needs no table.
export async function computeSipaFactoryPins(
  chainId: number,
  mixer: string,
  inputs: SipaFactoryInputs,
): Promise<SipaFactoryPins> {
  requireValue(/^[!-~]+$/.test(mixer), 'invalid Etherplan mixer');
  const codes = factoryInitcodes(inputs);
  const salt = keccak256(stringToBytes(mixer));
  return withLocalChain(chainId, rpc =>
    Object.fromEntries(
      sipaTypes.map(type => {
        const factory = derivedAddress(mixer, codes[type]);
        cast(['send', create2Factory, salt + codes[type].slice(2), '--rpc-url', rpc, '--private-key', anvilKey]);
        const implementation = stringField(
          cast(['call', factory, 'IMPLEMENTATION()(address)', '--rpc-url', rpc]),
          `${type} SIPA implementation`,
          address,
        ).toLowerCase();
        requireValue(
          implementation === lastWord(cast(['compute-address', factory, '--nonce', '1'])).toLowerCase(),
          `the ${type} SIPA implementation is not the first contract its factory created`,
        );
        requireValue(
          cast(['call', implementation, 'SIPA_FACTORY()(address)', '--rpc-url', rpc]).toLowerCase() === factory,
          `the ${type} SIPA implementation names another factory`,
        );
        for (const at of [factory, implementation])
          requireValue(
            cast(['call', at, 'FORWARDING_TABLE()(address)', '--rpc-url', rpc]).toLowerCase() ===
              inputs.forwardingTable.toLowerCase(),
            `the ${type} SIPA factory or implementation pins another forwarding table`,
          );
        const codeHash = (at: string) => stringField(cast(['codehash', at, '--rpc-url', rpc]), `${at} code hash`, bytes32);
        return [
          type,
          { factory, implementation, factoryCodeHash: codeHash(factory), implementationCodeHash: codeHash(implementation) },
        ];
      }),
    ) as SipaFactoryPins,
  );
}

// The SIPA factory of each type in a pins record.
export function pinnedFactories(pins: SipaFactoryPins): SipaFactories {
  return Object.fromEntries(sipaTypes.map(type => [type, pins[type].factory])) as SipaFactories;
}

export function parseSipaFactories(value: unknown, what: string): SipaFactories {
  const factories = record(value, what);
  requireValue(
    Object.keys(factories).length === sipaTypes.length && sipaTypes.every(type => type in factories),
    `${what} must name the factory of each SIPA type`,
  );
  return Object.fromEntries(
    sipaTypes.map(type => [type, stringField(factories[type], `${what} ${type}`, address).toLowerCase()]),
  ) as SipaFactories;
}
