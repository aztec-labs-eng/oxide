import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Abi, type Hex, decodeEventLog, encodeDeployData, getContractAddress, keccak256 } from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { etherplanMixer } from '../lib/unit_id.js';
import type { DeploymentProof } from '../lib/unit_result.js';
import type { BridgeSeed, BridgeSeedDocument } from './parse_bridge_seed.js';

// The contracts of the bridge factory that a Portal binds.
type Factory = {
  teeRegistry: string;
  registryAddress: string;
  rollupVersion: string;
  frozenNotesVerifier: string;
  frozenDepositsVerifier: string;
  unprocessedDepositVerifier: string;
};

// The parameters of a Portal that its bridge sets, in the order of the Portal constructor. The PortalFactory takes the
// parameters with `caps` in its PortalCaps tuple, and each other one after the tuple, in deployPortal,
// predictPortalAddress and the PortalDeployed event. `getter` is the Portal getter that holds the parameter. The
// portal module of the root takes each parameter as a variable with the same name. The address of a Portal commits to
// each parameter.
const parameters = [
  { name: 'txAmountCap', type: 'uint128', caps: true, getter: 'TX_AMOUNT_CAP' },
  { name: 'rate', type: 'uint256', caps: true, getter: 'RATE' },
  { name: 'globalLimit', type: 'uint256', caps: true, getter: 'GLOBAL_LIMIT' },
  // The DepositAuth on the L2 that the Portal takes authorizations from, or zero for none.
  { name: 'depositAuth', type: 'bytes32', caps: false, getter: 'DEPOSIT_AUTH' },
] as const;
type Parameter = (typeof parameters)[number];
const caps = parameters.filter(parameter => parameter.caps);
const afterCaps = parameters.filter(parameter => !parameter.caps);

export type PortalParameters = Record<Parameter['name'], string>;
// The terms of a Portal: the PortalFactory that deploys it, its underlying token and its parameters.
export type PortalTerms = { portalFactory: string; underlying: string } & PortalParameters;
export type PortalBinding = PortalTerms & { portal: string; l2Token: string };
// The root binding of a bridge: its predicted Portal with the runtime hash, and its L2 token.
type RootBinding = { portal: string; portalCodeHash: string; l2Token: string };

export const noDepositAuth = `0x${'00'.repeat(32)}`;

// The parameters of the Portal of a bridge. The Portal names the DepositAuth of its bridge factory, or none when the
// factory has none or the bridge seed sets `"depositAuth": "none"`.
export function portalParameters(seed: BridgeSeed, factoryDepositAuth: string | undefined): PortalParameters {
  return {
    txAmountCap: seed.txAmountCap,
    rate: seed.rate,
    globalLimit: seed.globalLimit,
    depositAuth:
      seed.depositAuth === 'none' || factoryDepositAuth === undefined
        ? noDepositAuth
        : stringField(factoryDepositAuth, 'DepositAuth', bytes32),
  };
}

// The terms of the Portal of a bridge, from its seed and the DepositAuth of its bridge factory.
export function portalTerms(
  seed: BridgeSeed,
  portalFactory: string,
  factoryDepositAuth: string | undefined,
): PortalTerms {
  return { portalFactory, underlying: seed.underlyingAddress, ...portalParameters(seed, factoryDepositAuth) };
}

// The terms of the Portal that the root's deployPortal call creates, from the arguments of the call:
// (underlying, l2Token, caps, ...the parameters after the caps).
export function portalCallTerms(portalFactory: string, args: readonly unknown[]): PortalTerms {
  const tuple = args[2] as unknown[];
  return {
    portalFactory,
    underlying: String(args[0]),
    ...(Object.fromEntries([
      ...caps.map((parameter, index) => [parameter.name, String(tuple[index])]),
      ...afterCaps.map((parameter, index) => [parameter.name, String(args[3 + index])]),
    ]) as PortalParameters),
  };
}

const abiValue = (parameter: Parameter, value: string) => (parameter.type === 'bytes32' ? value : BigInt(value));

const portalEvent: Abi = [
  {
    type: 'event',
    name: 'PortalDeployed',
    inputs: [
      { name: 'portal', type: 'address', indexed: true },
      { name: 'underlying', type: 'address', indexed: true },
      { name: 'l2Token', type: 'bytes32', indexed: false },
      { name: 'caps', type: 'tuple', indexed: false, components: caps.map(({ name, type }) => ({ name, type })) },
      ...afterCaps.map(({ name, type }) => ({ name, type, indexed: false })),
    ],
  },
];

function initcode(args: unknown[]): Hex {
  const name = 'OxidePortal';
  const file = path.join(root, `dist/l1_contracts/artifacts/${name}.sol/${name}.json`);
  const artifact = record(parseJson(readFileSync(file), file), file);
  const bytecode = record(artifact.bytecode, `${name} bytecode`);
  requireValue(
    Object.keys(record(bytecode.linkReferences ?? {}, `${name} links`)).length === 0,
    `${name} needs linked libraries`,
  );
  requireValue(Array.isArray(artifact.abi), `${name} artifact has no ABI`);
  return encodeDeployData({
    abi: artifact.abi as Abi,
    bytecode: stringField(bytecode.object, `${name} init code`, /^0x(?:[a-fA-F0-9]{2})+$/) as Hex,
    args,
  });
}

// The address and the init code hash that the factory gives for the terms, from the built Portal artifact. The factory
// uses a zero salt. The L2 token is read during creation, so it does not change the address. Etherplan owns the factory
// address; this calculation only follows the CREATE2 of the factory.
export function predictPortal(factory: Factory, terms: PortalTerms): { portal: string; initcodeHash: string } {
  const code = initcode([
    factory.teeRegistry,
    terms.underlying,
    factory.registryAddress,
    BigInt(factory.rollupVersion),
    {
      frozenNotes: factory.frozenNotesVerifier,
      frozenDeposits: factory.frozenDepositsVerifier,
      unprocessedDeposit: factory.unprocessedDepositVerifier,
    },
    ...parameters.map(parameter => abiValue(parameter, terms[parameter.name])),
  ]);
  return {
    portal: getContractAddress({
      opcode: 'CREATE2',
      from: terms.portalFactory as Hex,
      salt: `0x${'00'.repeat(32)}`,
      bytecode: code,
    }),
    initcodeHash: keccak256(code),
  };
}

// The address that the deployed factory's predictPortalAddress gives for the terms.
export function livePortalAddress(terms: PortalTerms, rpc = l1Rpc()): string {
  const types = ['address', `(${caps.map(parameter => parameter.type).join(',')})`, ...afterCaps.map(item => item.type)];
  const result = run('cast', [
    'call',
    terms.portalFactory,
    `predictPortalAddress(${types.join(',')})(address)`,
    terms.underlying,
    `(${caps.map(parameter => terms[parameter.name]).join(',')})`,
    ...afterCaps.map(parameter => terms[parameter.name]),
    '--rpc-url',
    rpc,
  ]).stdout.trim();
  requireValue(address.test(result), `the factory ${terms.portalFactory} returned an invalid Portal: ${result}`);
  return result;
}

// The getter of each parameter of the Portal, with its expected value.
export function portalTermGetters(terms: PortalTerms): [string, string, string][] {
  return parameters.map(parameter => [
    `${parameter.getter}()(${parameter.type})`,
    terms[parameter.name],
    `Portal ${parameter.name}`,
  ]);
}

// The root variables of a bridge: the inputs of its Portal and periphery modules.
export function portalVariables(
  environment: string,
  id: string,
  document: BridgeSeedDocument,
  binding: RootBinding,
  factoryDepositAuth: string | undefined,
): Record<string, unknown> {
  return {
    mixer: etherplanMixer(environment, 'bridge', id),
    underlyingAddress: document.deployment.underlyingAddress,
    underlyingCodeHash: document.deployment.underlyingCodeHash,
    portal: binding.portal,
    portalCodeHash: binding.portalCodeHash,
    l2Token: binding.l2Token,
    ...portalParameters(document.deployment, factoryDepositAuth),
  };
}

// A checked getter establishes the live binding. The factory's event additionally proves the creation provenance
// that bridge records have always required. A receipt cannot substitute another token, underlying or parameter.
export function requirePortalCreation(value: unknown, expected: PortalBinding, codeHash: string): DeploymentProof {
  const receipt = record(value, 'Portal creation receipt');
  requireValue(['0x1', '1', 1].includes(receipt.status as string | number), 'Portal creation transaction failed');
  requireValue(Array.isArray(receipt.logs), 'Portal creation receipt has no logs');
  const events = receipt.logs.flatMap(value => {
    const log = record(value, 'Portal creation log');
    if (String(log.address).toLowerCase() !== expected.portalFactory.toLowerCase()) return [];
    try {
      const { args } = decodeEventLog({
        abi: portalEvent,
        data: log.data as Hex,
        topics: log.topics as [Hex, ...Hex[]],
      }) as unknown as { args: Record<string, unknown> };
      return String(args.portal).toLowerCase() === expected.portal.toLowerCase() ? [args] : [];
    } catch {
      return [];
    }
  });
  requireValue(events.length === 1, 'PortalFactory receipt has no single PortalDeployed event for the Portal');
  const event = events[0]!;
  const eventCaps = record(event.caps, 'PortalDeployed caps');
  const same = (actual: unknown, wanted: string) => String(actual).toLowerCase() === wanted.toLowerCase();
  requireValue(
    same(event.underlying, expected.underlying) &&
      same(event.l2Token, expected.l2Token) &&
      parameters.every(parameter =>
        same((parameter.caps ? eventCaps : event)[parameter.name], expected[parameter.name]),
      ),
    'PortalDeployed event has another underlying, token or parameter',
  );
  const block = stringField(receipt.blockNumber, 'Portal creation block', /^(?:0x[0-9a-fA-F]+|[1-9][0-9]*)$/);
  requireValue(BigInt(block) > 0n, 'invalid Portal creation block');
  return {
    blockNumber: BigInt(block).toString(),
    transactionHash: stringField(receipt.transactionHash, 'Portal creation transaction', bytes32),
    blockHash: stringField(receipt.blockHash, 'Portal creation block hash', bytes32),
    codeHash: stringField(codeHash, 'Portal code hash', bytes32),
  };
}

export function verifyPortalCreation(
  rpc: string,
  txHash: string,
  expected: PortalBinding,
  codeHash: string,
): DeploymentProof {
  stringField(txHash, 'Portal creation transaction', bytes32);
  const receipt = parseJson(
    run('cast', ['receipt', txHash, '--json', '--rpc-url', rpc]).stdout,
    'Portal creation receipt',
  );
  const proof = requirePortalCreation(receipt, expected, codeHash);
  requireValue(
    proof.transactionHash.toLowerCase() === txHash.toLowerCase(),
    'Portal receipt names another transaction',
  );
  requireValue(
    run('cast', ['block', proof.blockNumber, '--field', 'hash', '--rpc-url', rpc]).stdout.trim().toLowerCase() ===
      proof.blockHash.toLowerCase(),
    'Portal creation receipt is not canonical',
  );
  requireValue(
    run('cast', ['codehash', expected.portal, '--rpc-url', rpc]).stdout.trim().toLowerCase() === codeHash.toLowerCase(),
    'Portal runtime differs from its pin',
  );
  return proof;
}
