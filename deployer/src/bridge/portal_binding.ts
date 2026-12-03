import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Abi, type Hex, decodeEventLog, encodeDeployData, getContractAddress, keccak256 } from 'viem';

import { address, bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { etherplanMixer } from '../lib/unit_id.js';
import type { DeploymentProof } from '../lib/unit_result.js';
import { type BridgeSeed, type BridgeSeedDocument, isVerifiedSeed, plainSeed } from './parse_bridge_seed.js';

// The contracts of the bridge factory that a Portal binds.
type Factory = {
  teeRegistry: string;
  registryAddress: string;
  rollupVersion: string;
  frozenNotesVerifier: string;
  frozenDepositsVerifier: string;
  unprocessedDepositVerifier: string;
};
type Caps = { txAmountCap: string; rate: string; globalLimit: string };
type PlainTerms = { portalFactory: string; underlying: string } & Caps;
type VerifiedTerms = { portalFactory: string; underlying: string; txAmountCap: string; depositAuth: string };
// The terms of a Portal of a PortalFactory, with its caps, or of a Portal of a VerifiedPortalFactory, with its cap and
// its DepositAuth.
export type PortalTerms = PlainTerms | VerifiedTerms;
export type PortalBinding = PortalTerms & { portal: string; l2Token: string };
// The root binding of a bridge: its predicted Portal with the runtime hash, its L2 token, and the DepositAuth of a
// verified bridge.
type RootBinding = { portal: string; portalCodeHash: string; l2Token: string; depositAuth?: string };

// The two kinds of Portal. A plain Portal comes from the PortalFactory of the bridge factory and has caps. A verified
// Portal comes from the VerifiedPortalFactory of the bridge factory, has a cap, and takes a deposit only after an
// authorization from its DepositAuth on the L2. A kind gives only what differs between them, so the bridge flow is
// the same for both.
export type PortalKind = {
  // The root modules of a bridge of this kind: the module of its Portal, and the module of its periphery.
  readonly portalModule: 'portal' | 'verifiedPortal';
  readonly bridgeModule: 'bridge' | 'verifiedBridge';
  // The root variable that has one field for each bridge of this kind.
  readonly rootVariable: 'bridges' | 'verifiedBridges';
  // The factory of this kind in the bridge factory.
  factory(factories: { portalFactory: string; verifiedPortalFactory?: string }): string;
  // The terms of the Portal from the seed of its bridge. A verified bridge also needs its DepositAuth.
  terms(seed: BridgeSeed, portalFactory: string, depositAuth?: string): PortalTerms;
  // The terms of the Portal that the root's deployPortal call creates, from the arguments of the call.
  callTerms(portalFactory: string, args: readonly unknown[]): PortalTerms;
  // The address and the init code hash that the factory gives for the terms, from the built Portal artifact.
  predict(factory: Factory, terms: PortalTerms): { portal: string; initcodeHash: string };
  // The address that the deployed factory gives for the terms.
  livePortalAddress(terms: PortalTerms, rpc?: string): string;
  // The getters of the Portal that hold the terms of this kind, with their expected values.
  termGetters(terms: PortalTerms): [string, string, string][];
  // The root variables of a bridge of this kind: the inputs of its Portal and periphery modules.
  variables(
    environment: string,
    id: string,
    document: BridgeSeedDocument,
    binding: RootBinding,
  ): Record<string, unknown>;
  readonly event: Abi;
  // Whether the decoded PortalDeployed event has the terms.
  eventHasTerms(event: Record<string, unknown>, terms: PortalTerms): boolean;
};

const portalEvent = [
  {
    type: 'event',
    name: 'PortalDeployed',
    inputs: [
      { name: 'portal', type: 'address', indexed: true },
      { name: 'underlying', type: 'address', indexed: true },
      { name: 'l2Token', type: 'bytes32', indexed: false },
      {
        name: 'caps',
        type: 'tuple',
        indexed: false,
        components: [
          { name: 'txAmountCap', type: 'uint128' },
          { name: 'rate', type: 'uint256' },
          { name: 'globalLimit', type: 'uint256' },
        ],
      },
    ],
  },
] as const;

const verifiedPortalEvent = [
  {
    type: 'event',
    name: 'PortalDeployed',
    inputs: [
      { name: 'portal', type: 'address', indexed: true },
      { name: 'underlying', type: 'address', indexed: true },
      { name: 'l2Token', type: 'bytes32', indexed: false },
      { name: 'txAmountCap', type: 'uint128', indexed: false },
      { name: 'depositAuth', type: 'bytes32', indexed: false },
    ],
  },
] as const;

function initcode(name: 'OxidePortal' | 'VerifiedOxidePortal', args: unknown[]): Hex {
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

// Both factories use a zero salt. The L2 token is read during creation, so it does not change the address. Etherplan
// owns the factory addresses; this calculation only follows the CREATE2 of the factory.
function create2(factory: string, code: Hex) {
  return {
    portal: getContractAddress({
      opcode: 'CREATE2',
      from: factory as Hex,
      salt: `0x${'00'.repeat(32)}`,
      bytecode: code,
    }),
    initcodeHash: keccak256(code),
  };
}

// The address that a deployed factory's predictPortalAddress gives.
function livePrediction(factory: string, signature: string, args: string[], rpc: string): string {
  const result = run('cast', ['call', factory, signature, ...args, '--rpc-url', rpc]).stdout.trim();
  requireValue(address.test(result), `the factory ${factory} returned an invalid Portal: ${result}`);
  return result;
}

// The plain Portal and the verified Portal take the same first constructor arguments.
const commonArgs = (factory: Factory, terms: PortalTerms) => [
  factory.teeRegistry,
  terms.underlying,
  factory.registryAddress,
  BigInt(factory.rollupVersion),
  {
    frozenNotes: factory.frozenNotesVerifier,
    frozenDeposits: factory.frozenDepositsVerifier,
    unprocessedDeposit: factory.unprocessedDepositVerifier,
  },
];

const plainTerms = (terms: PortalTerms): PlainTerms => {
  requireValue(!('depositAuth' in terms), 'the terms are of a verified Portal');
  return terms;
};
const verifiedTerms = (terms: PortalTerms): VerifiedTerms => {
  requireValue('depositAuth' in terms, 'the terms are of a plain Portal');
  return terms;
};

// The root variables that both kinds give.
function commonVariables(environment: string, id: string, document: BridgeSeedDocument, binding: RootBinding) {
  return {
    mixer: etherplanMixer(environment, 'bridge', id),
    underlyingAddress: document.deployment.underlyingAddress,
    underlyingCodeHash: document.deployment.underlyingCodeHash,
    portal: binding.portal,
    portalCodeHash: binding.portalCodeHash,
    l2Token: binding.l2Token,
    txAmountCap: document.deployment.txAmountCap,
    subsidyPolicyEnabled: true,
    subsidyPerProverClaim: document.policies.pricing.subsidyPerProverClaim,
  };
}

export const plainPortalKind: PortalKind = {
  portalModule: 'portal',
  bridgeModule: 'bridge',
  rootVariable: 'bridges',
  factory: factories => factories.portalFactory,
  terms: (seed, portalFactory) => {
    const { underlyingAddress, txAmountCap, rate, globalLimit } = plainSeed(seed);
    return { portalFactory, underlying: underlyingAddress, txAmountCap, rate, globalLimit };
  },
  callTerms: (portalFactory, args) => {
    const caps = args[2] as unknown[];
    return {
      portalFactory,
      underlying: String(args[0]),
      txAmountCap: String(caps[0]),
      rate: String(caps[1]),
      globalLimit: String(caps[2]),
    };
  },
  predict: (factory, value) => {
    const terms = plainTerms(value);
    return create2(
      terms.portalFactory,
      initcode('OxidePortal', [
        ...commonArgs(factory, terms),
        BigInt(terms.txAmountCap),
        BigInt(terms.rate),
        BigInt(terms.globalLimit),
      ]),
    );
  },
  livePortalAddress: (value, rpc = l1Rpc()) => {
    const terms = plainTerms(value);
    return livePrediction(
      terms.portalFactory,
      'predictPortalAddress(address,(uint128,uint256,uint256))(address)',
      [terms.underlying, `(${terms.txAmountCap},${terms.rate},${terms.globalLimit})`],
      rpc,
    );
  },
  termGetters: value => {
    const terms = plainTerms(value);
    return [
      ['RATE()(uint256)', terms.rate, 'Portal rate'],
      ['GLOBAL_LIMIT()(uint256)', terms.globalLimit, 'Portal global limit'],
    ];
  },
  variables: (environment, id, document, binding) => {
    const seed = plainSeed(document.deployment, `bridge ${id}`);
    return { ...commonVariables(environment, id, document, binding), rate: seed.rate, globalLimit: seed.globalLimit };
  },
  event: portalEvent,
  eventHasTerms: (event, value) => {
    const terms = plainTerms(value);
    const caps = event.caps as Record<string, bigint> | undefined;
    return (
      caps !== undefined &&
      caps.txAmountCap === BigInt(terms.txAmountCap) &&
      caps.rate === BigInt(terms.rate) &&
      caps.globalLimit === BigInt(terms.globalLimit)
    );
  },
};

export const verifiedPortalKind: PortalKind = {
  portalModule: 'verifiedPortal',
  bridgeModule: 'verifiedBridge',
  rootVariable: 'verifiedBridges',
  factory: factories => {
    requireValue(factories.verifiedPortalFactory, 'the root has no VerifiedPortalFactory');
    return factories.verifiedPortalFactory;
  },
  terms: (seed, portalFactory, depositAuth) => {
    requireValue(isVerifiedSeed(seed), 'the bridge is not a verified bridge');
    requireValue(depositAuth, 'a verified Portal needs its DepositAuth');
    return {
      portalFactory,
      underlying: seed.underlyingAddress,
      txAmountCap: seed.txAmountCap,
      depositAuth: stringField(depositAuth, 'DepositAuth', bytes32),
    };
  },
  callTerms: (portalFactory, args) => ({
    portalFactory,
    underlying: String(args[0]),
    txAmountCap: String(args[2]),
    depositAuth: stringField(String(args[3]), 'DepositAuth', bytes32),
  }),
  // The address commits to the DepositAuth, so a Portal for another DepositAuth has another address.
  predict: (factory, value) => {
    const terms = verifiedTerms(value);
    return create2(
      terms.portalFactory,
      initcode('VerifiedOxidePortal', [...commonArgs(factory, terms), BigInt(terms.txAmountCap), terms.depositAuth]),
    );
  },
  livePortalAddress: (value, rpc = l1Rpc()) => {
    const terms = verifiedTerms(value);
    return livePrediction(
      terms.portalFactory,
      'predictPortalAddress(address,uint128,bytes32)(address)',
      [terms.underlying, terms.txAmountCap, terms.depositAuth],
      rpc,
    );
  },
  termGetters: value => [['DEPOSIT_AUTH()(bytes32)', verifiedTerms(value).depositAuth, 'Portal DepositAuth']],
  variables: (environment, id, document, binding) => {
    requireValue(isVerifiedSeed(document.deployment), `bridge ${id} is not a verified bridge`);
    requireValue(binding.depositAuth, `verified bridge ${id} needs its DepositAuth`);
    return { ...commonVariables(environment, id, document, binding), depositAuth: binding.depositAuth };
  },
  event: verifiedPortalEvent,
  eventHasTerms: (event, value) => {
    const terms = verifiedTerms(value);
    return (
      event.txAmountCap === BigInt(terms.txAmountCap) &&
      String(event.depositAuth).toLowerCase() === terms.depositAuth.toLowerCase()
    );
  },
};

export const portalKinds = [plainPortalKind, verifiedPortalKind] as const;

export function portalKindOf(seed: BridgeSeed): PortalKind {
  return isVerifiedSeed(seed) ? verifiedPortalKind : plainPortalKind;
}

// The kind of the Portal that a root module deploys, or undefined for a module that deploys no Portal.
export function portalKindOfModule(module: unknown): PortalKind | undefined {
  return portalKinds.find(kind => kind.portalModule === module);
}

const kindOfTerms = (terms: PortalTerms): PortalKind => ('depositAuth' in terms ? verifiedPortalKind : plainPortalKind);

// A checked getter establishes the live binding. The factory's event additionally proves the creation provenance
// that bridge records have always required. A receipt cannot substitute another token, underlying or cap.
export function requirePortalCreation(value: unknown, expected: PortalBinding, codeHash: string): DeploymentProof {
  const receipt = record(value, 'Portal creation receipt');
  requireValue(['0x1', '1', 1].includes(receipt.status as string | number), 'Portal creation transaction failed');
  requireValue(Array.isArray(receipt.logs), 'Portal creation receipt has no logs');
  const kind = kindOfTerms(expected);
  const events = receipt.logs.flatMap(value => {
    const log = record(value, 'Portal creation log');
    if (String(log.address).toLowerCase() !== expected.portalFactory.toLowerCase()) return [];
    try {
      const { args } = decodeEventLog({
        abi: kind.event,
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
  requireValue(
    String(event.underlying).toLowerCase() === expected.underlying.toLowerCase() &&
      String(event.l2Token).toLowerCase() === expected.l2Token.toLowerCase() &&
      kind.eventHasTerms(event, expected),
    'PortalDeployed event has another underlying, token or caps',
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
