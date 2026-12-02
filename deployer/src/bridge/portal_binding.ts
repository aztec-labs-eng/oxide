import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type Abi, type Hex, decodeEventLog, encodeDeployData, getContractAddress, keccak256 } from 'viem';

import { bytes32, parseJson, record, requireValue, root, run, stringField } from '../lib/commands.js';
import type { DeploymentProof } from '../lib/unit_result.js';

type Factory = {
  portalFactory: string;
  teeRegistry: string;
  registryAddress: string;
  rollupVersion: string;
  frozenNotesVerifier: string;
  frozenDepositsVerifier: string;
  unprocessedDepositVerifier: string;
};
type Caps = { txAmountCap: string; rate: string; globalLimit: string };
// The terms of a Portal of a PortalFactory, with its caps, or of a Portal of a VerifiedPortalFactory, with its cap and
// its DepositAuth.
export type PortalTerms = { portalFactory: string; underlying: string } & (
  | Caps
  | { txAmountCap: string; depositAuth: string }
);
export type PortalBinding = PortalTerms & { portal: string; l2Token: string };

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

// PortalFactory uses this init code and a zero salt. The L2 token is read during creation, so it does not change
// the address. Etherplan owns the factory addresses; this calculation only follows PortalFactory's CREATE2.
export function portalBinding(factory: Factory, seed: Caps & { underlyingAddress: string }) {
  return create2(
    factory.portalFactory,
    initcode('OxidePortal', [
      factory.teeRegistry,
      seed.underlyingAddress,
      factory.registryAddress,
      BigInt(factory.rollupVersion),
      [factory.frozenNotesVerifier, factory.frozenDepositsVerifier, factory.unprocessedDepositVerifier],
      BigInt(seed.txAmountCap),
      BigInt(seed.rate),
      BigInt(seed.globalLimit),
    ]),
  );
}

// VerifiedPortalFactory uses this init code and a zero salt. The address commits to the DepositAuth, so a Portal for
// another DepositAuth has another address. `factory.portalFactory` is the VerifiedPortalFactory of the bridge factory.
export function verifiedPortalBinding(
  factory: Factory,
  seed: { underlyingAddress: string; txAmountCap: string },
  depositAuth: string,
) {
  return create2(
    factory.portalFactory,
    initcode('VerifiedOxidePortal', [
      factory.teeRegistry,
      seed.underlyingAddress,
      factory.registryAddress,
      BigInt(factory.rollupVersion),
      {
        frozenNotes: factory.frozenNotesVerifier,
        frozenDeposits: factory.frozenDepositsVerifier,
        unprocessedDeposit: factory.unprocessedDepositVerifier,
      },
      BigInt(seed.txAmountCap),
      stringField(depositAuth, 'DepositAuth', bytes32),
    ]),
  );
}

// A checked getter establishes the live binding. The factory's event additionally proves the creation provenance
// that bridge records have always required. A receipt cannot substitute another token, underlying or cap.
export function requirePortalCreation(value: unknown, expected: PortalBinding, codeHash: string): DeploymentProof {
  const receipt = record(value, 'Portal creation receipt');
  requireValue(['0x1', '1', 1].includes(receipt.status as string | number), 'Portal creation transaction failed');
  requireValue(Array.isArray(receipt.logs), 'Portal creation receipt has no logs');
  const verified = 'depositAuth' in expected;
  const events = receipt.logs.flatMap(value => {
    const log = record(value, 'Portal creation log');
    if (String(log.address).toLowerCase() !== expected.portalFactory.toLowerCase()) return [];
    try {
      const { args } = decodeEventLog({
        abi: verified ? verifiedPortalEvent : portalEvent,
        data: log.data as Hex,
        topics: log.topics as [Hex, ...Hex[]],
      });
      return args.portal.toLowerCase() === expected.portal.toLowerCase() ? [args] : [];
    } catch {
      return [];
    }
  });
  requireValue(events.length === 1, 'PortalFactory receipt has no single PortalDeployed event for the Portal');
  const event = events[0]!;
  const sameTerms =
    'caps' in event
      ? !verified &&
        event.caps.txAmountCap === BigInt(expected.txAmountCap) &&
        event.caps.rate === BigInt(expected.rate) &&
        event.caps.globalLimit === BigInt(expected.globalLimit)
      : verified &&
        event.txAmountCap === BigInt(expected.txAmountCap) &&
        event.depositAuth.toLowerCase() === expected.depositAuth.toLowerCase();
  requireValue(
    event.underlying.toLowerCase() === expected.underlying.toLowerCase() &&
      event.l2Token.toLowerCase() === expected.l2Token.toLowerCase() &&
      sameTerms,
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
