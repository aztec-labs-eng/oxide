import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Abi, type AbiParameter, type Hex, encodeDeployData, getContractAddress, keccak256 } from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';

// The parts of `etherplan compile` output that the feature tools read. Compile resolves variables and conditions
// and leaves out disabled resources; references to values, externals and contracts stay as `{ ref }` objects.
export type CompiledContract = {
  id: string;
  artifact: string;
  source?: string;
  salt: string;
  args: unknown[];
  after: string[];
  creationProofMode?: string;
  createdCode: { getter: string; createNonce: number }[];
};

export type CompiledSpec = {
  directory: string;
  values: Record<string, unknown>;
  externals: Record<string, string>;
  contracts: CompiledContract[];
  factory: string;
};

const etherplanCli = () => path.join(root, 'node_modules/etherplan/dist/cli.js');

// Runs `etherplan compile` in the project directory. `variableArgs` are Etherplan's --var and --var-file options.
export function compileSpec(directory: string, workspace: string, variableArgs: string[]): CompiledSpec {
  const result = run(process.execPath, [etherplanCli(), 'compile', '--workspace', workspace, ...variableArgs], {
    cwd: directory,
  });
  return parseCompiledSpec(parseJson(result.stdout, 'compiled Etherplan spec'), directory);
}

export function parseCompiledSpec(value: unknown, directory: string): CompiledSpec {
  const spec = record(value, 'compiled Etherplan spec');
  const factory = record(spec.factory, 'compiled spec factory');
  requireValue(Array.isArray(spec.contracts), 'compiled spec has no contract list');
  return {
    directory,
    values: record(spec.values ?? {}, 'compiled spec values'),
    externals: Object.fromEntries(
      Object.entries(record(spec.externals ?? {}, 'compiled spec externals')).map(([id, item]) => [
        id,
        stringField(record(item, `external ${id}`).address, `external ${id} address`, address),
      ]),
    ),
    contracts: spec.contracts.map(item => {
      const contract = record(item, 'compiled contract');
      const id = stringField(contract.id, 'compiled contract ID');
      requireValue(
        contract.libraries === undefined || Object.keys(record(contract.libraries, 'libraries')).length === 0,
        `contract:${id} links libraries, which the feature tools do not support`,
      );
      requireValue(contract.address === undefined, `contract:${id} has a fixed address; deploy it with a salt`);
      requireValue(Array.isArray(contract.args ?? []), `contract:${id} args must be a list`);
      const created = Array.isArray(contract.createdCode) ? contract.createdCode : [];
      return {
        id,
        artifact: stringField(contract.artifact, `contract:${id} artifact`),
        ...(contract.source === undefined ? {} : { source: stringField(contract.source, `contract:${id} source`) }),
        salt: stringField(contract.salt, `contract:${id} salt`, bytes32),
        args: (contract.args ?? []) as unknown[],
        after: Array.isArray(contract.after) ? contract.after.map(String) : [],
        ...(contract.creationProofMode === undefined
          ? {}
          : { creationProofMode: stringField(contract.creationProofMode, `contract:${id} creation proof mode`) }),
        createdCode: created.map((child, index) => {
          const entry = record(child, `contract:${id} createdCode[${index}]`);
          requireValue(
            Number.isSafeInteger(entry.createNonce) && (entry.createNonce as number) > 0,
            `contract:${id} createdCode[${index}] needs a positive create nonce`,
          );
          return {
            getter: stringField(entry.getter, `contract:${id} createdCode[${index}].getter`),
            createNonce: entry.createNonce as number,
          };
        }),
      };
    }),
    factory: stringField(factory.address, 'compiled spec factory address', address),
  };
}

type Artifact = { abi: Abi; bytecode: Hex };

function readArtifact(spec: CompiledSpec, contract: CompiledContract): Artifact {
  const file = path.resolve(spec.directory, contract.artifact);
  const compiled = record(parseJson(readFileSync(file), file), file);
  requireValue(Array.isArray(compiled.abi), `${contract.artifact} has no ABI`);
  const bytecode = record(compiled.bytecode, `${contract.artifact} bytecode`);
  const links = record(bytecode.linkReferences ?? {}, `${contract.artifact} link references`);
  requireValue(Object.keys(links).length === 0, `${contract.artifact} needs linked libraries`);
  return {
    abi: compiled.abi as Abi,
    bytecode: stringField(bytecode.object, `${contract.artifact} initcode`, /^0x([0-9a-fA-F]{2})+$/) as Hex,
  };
}

// Converts a resolved value to the form viem encodes for an ABI parameter.
function coerce(parameter: AbiParameter, value: unknown, what: string): unknown {
  const array = /^(.*)\[(\d*)\]$/.exec(parameter.type);
  if (array) {
    requireValue(Array.isArray(value), `${what} must be a list`);
    const element = { ...parameter, type: array[1]! } as AbiParameter;
    return value.map((item, index) => coerce(element, item, `${what}[${index}]`));
  }
  if (parameter.type === 'tuple') {
    const components = (parameter as AbiParameter & { components: readonly AbiParameter[] }).components;
    const items = Array.isArray(value) ? value : components.map(component => record(value, what)[component.name ?? '']);
    requireValue(items.length === components.length, `${what} must have ${components.length} fields`);
    return components.map((component, index) => coerce(component, items[index], `${what}.${component.name ?? index}`));
  }
  if (/^u?int\d*$/.test(parameter.type)) {
    requireValue(
      typeof value === 'number' || (typeof value === 'string' && /^(0|-?[1-9][0-9]*)$/.test(value)),
      `${what} must be an integer`,
    );
    return BigInt(value as string | number);
  }
  if (parameter.type === 'bool') {
    requireValue(typeof value === 'boolean', `${what} must be a boolean`);
    return value;
  }
  requireValue(typeof value === 'string', `${what} must be a string`);
  return value;
}

// Contract addresses, initcode and dependencies of a compiled spec, without reading the chain. Etherplan deploys
// every contract through its CREATE2 factory, so each address follows from the factory, the salt and the initcode.
export class SpecResolver {
  private readonly addresses = new Map<string, string>();
  private readonly initcodes = new Map<string, Hex>();
  private readonly resolving = new Set<string>();

  constructor(readonly spec: CompiledSpec) {}

  contract(id: string): CompiledContract {
    const contract = this.spec.contracts.find(item => item.id === id);
    requireValue(contract, `the spec has no contract:${id}`);
    return contract;
  }

  // The contracts that `id` reads in its arguments or waits for with `after`.
  dependencies(id: string): string[] {
    const found = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value !== null && typeof value === 'object') {
        const ref = (value as { ref?: unknown }).ref;
        if (typeof ref === 'string') {
          const match = /^contracts\.([^.]+)\.address$/.exec(ref);
          if (match) found.add(match[1]!);
        } else Object.values(value).forEach(visit);
      }
    };
    const contract = this.contract(id);
    visit(contract.args);
    for (const item of contract.after) if (item.startsWith('contract:')) found.add(item.slice('contract:'.length));
    return [...found].sort();
  }

  private resolve(value: unknown, what: string): unknown {
    if (Array.isArray(value)) return value.map((item, index) => this.resolve(item, `${what}[${index}]`));
    if (value === null || typeof value !== 'object') return value;
    const ref = (value as { ref?: unknown }).ref;
    if (typeof ref !== 'string') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, this.resolve(item, `${what}.${key}`)]),
      );
    }
    const valueRef = /^values\.(.+)$/.exec(ref);
    if (valueRef) {
      requireValue(valueRef[1]! in this.spec.values, `${what} names unknown value ${valueRef[1]}`);
      return this.spec.values[valueRef[1]!];
    }
    const externalRef = /^externals\.([^.]+)\.address$/.exec(ref);
    if (externalRef) {
      const external = this.spec.externals[externalRef[1]!];
      requireValue(external, `${what} names unknown external ${externalRef[1]}`);
      return external;
    }
    const contractRef = /^contracts\.([^.]+)\.address$/.exec(ref);
    if (contractRef) return this.address(contractRef[1]!);
    throw new Error(`${what} has a reference the feature tools cannot resolve: ${ref}`);
  }

  initcode(id: string): Hex {
    const cached = this.initcodes.get(id);
    if (cached) return cached;
    requireValue(!this.resolving.has(id), `contract:${id} depends on its own address`);
    this.resolving.add(id);
    const contract = this.contract(id);
    const artifact = readArtifact(this.spec, contract);
    const constructor = artifact.abi.find(item => item.type === 'constructor');
    const parameters = constructor && 'inputs' in constructor ? constructor.inputs : [];
    const args = this.resolve(contract.args, `contract:${id} args`) as unknown[];
    requireValue(args.length === parameters.length, `contract:${id} takes ${parameters.length} arguments`);
    const encoded = parameters.map((parameter, index) =>
      coerce(parameter, args[index], `contract:${id} argument ${parameter.name || index}`),
    );
    const initcode =
      parameters.length === 0
        ? artifact.bytecode
        : encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: encoded });
    this.resolving.delete(id);
    this.initcodes.set(id, initcode);
    return initcode;
  }

  initcodeHash(id: string): string {
    return keccak256(this.initcode(id));
  }

  address(id: string): string {
    const cached = this.addresses.get(id);
    if (cached) return cached;
    const value = getContractAddress({
      opcode: 'CREATE2',
      from: this.spec.factory as Hex,
      salt: this.contract(id).salt as Hex,
      bytecode: this.initcode(id),
    }).toLowerCase();
    this.addresses.set(id, value);
    return value;
  }

  // Every contract after the contracts it depends on.
  deploymentOrder(): string[] {
    const order: string[] = [];
    const visit = (id: string, path: string[]) => {
      if (order.includes(id)) return;
      requireValue(!path.includes(id), `contracts depend on each other: ${[...path, id].join(' -> ')}`);
      for (const dependency of this.dependencies(id)) visit(dependency, [...path, id]);
      order.push(id);
    };
    for (const contract of this.spec.contracts) visit(contract.id, []);
    return order;
  }
}
