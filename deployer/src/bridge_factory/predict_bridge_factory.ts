import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type Abi, type Hex, encodeDeployData, getContractAddress } from 'viem';

import { compileSpec } from '../feature/etherplan_spec.js';
import { computeFeaturePins } from '../feature/feature_pins.js';
import {
  address,
  bytes32,
  cleanCommit,
  parseJson,
  record,
  requireIgnoredOutput,
  requireValue,
  root,
  stringField,
} from '../lib/commands.js';
import { l1Rpc } from '../lib/l2.js';
import { sha256 } from '../lib/s3_catalog_store.js';
import type { BridgeFactoryBody } from './bridge_factory_receipt.js';

const verifierFields = [
  'frozenNotesRefundVerifier',
  'frozenDepositsRefundVerifier',
  'unprocessedDepositRefundVerifier',
] as const;
const keyFields = [
  'frozenNotesRefundVkSha256',
  'frozenDepositsRefundVkSha256',
  'unprocessedDepositRefundVkSha256',
] as const;
export type FactoryBindings = Pick<
  BridgeFactoryBody,
  | 'rollupVersion'
  | 'rollup'
  | 'owner'
  | 'teeRegistry'
  | 'portalFactory'
  | (typeof verifierFields)[number]
  | (typeof keyFields)[number]
> & { teeRegistryCodeHash: string; portalFactoryCodeHash: string };

export function factoryBindings(factory: BridgeFactoryBody): FactoryBindings {
  return {
    rollupVersion: factory.rollupVersion,
    rollup: factory.rollup,
    owner: factory.owner,
    teeRegistry: factory.teeRegistry,
    portalFactory: factory.portalFactory,
    teeRegistryCodeHash: factory.teeRegistryDeployment.codeHash,
    portalFactoryCodeHash: factory.portalFactoryDeployment.codeHash,
    ...Object.fromEntries([...verifierFields, ...keyFields].map(key => [key, factory[key]])),
  } as FactoryBindings;
}

export function parseFactoryPrediction(value: unknown, environment: string, id: string): FactoryBindings {
  const prediction = record(value, 'factory prediction');
  requireValue(
    prediction.environment === environment &&
      prediction.bridgeFactoryId === id &&
      prediction.sourceCommit === cleanCommit(),
    'Factory prediction belongs to another deployment or source revision',
  );
  const fields: Record<string, string> = {};
  for (const key of ['rollup', 'owner', 'teeRegistry', 'portalFactory', ...verifierFields])
    fields[key] = stringField(prediction[key], key, address);
  for (const key of ['teeRegistryCodeHash', 'portalFactoryCodeHash'])
    fields[key] = stringField(prediction[key], key, bytes32);
  for (const key of keyFields) fields[key] = stringField(prediction[key], key, /^[0-9a-f]{64}$/);
  fields.rollupVersion = stringField(prediction.rollupVersion, 'rollupVersion', /^(0|[1-9][0-9]*)$/);
  return fields as FactoryBindings;
}

// CREATE2 uses the Portal creation code and constructor arguments, without a call to PortalFactory.
export function predictPortalAddressOffline(
  factory: Pick<
    FactoryBindings,
    'portalFactory' | 'teeRegistry' | 'rollupVersion' | (typeof verifierFields)[number]
  > & { registryAddress: string },
  underlying: string,
  caps: { txAmountCap: string; rate: string; globalLimit: string },
): string {
  const artifact = JSON.parse(
    readFileSync(path.join(root, 'dist/l1_contracts/artifacts/OxidePortal.sol/OxidePortal.json'), 'utf8'),
  );
  const initcode = encodeDeployData({
    abi: artifact.abi as Abi,
    bytecode: artifact.bytecode.object as Hex,
    args: [
      factory.teeRegistry,
      underlying,
      factory.registryAddress,
      BigInt(factory.rollupVersion),
      verifierFields.map(key => factory[key]),
      BigInt(caps.txAmountCap),
      BigInt(caps.rate),
      BigInt(caps.globalLimit),
    ],
  });
  return getContractAddress({
    opcode: 'CREATE2',
    from: factory.portalFactory as Hex,
    salt: `0x${'00'.repeat(32)}`,
    bytecode: initcode,
  }).toLowerCase();
}

// This is a prediction, never a published deployment record or creation proof.
export async function predictBridgeFactory(args: string[]): Promise<void> {
  const [inputFile, destination, ...extra] = args;
  requireValue(inputFile && destination && extra.length === 0, 'usage: predict_bridge_factory INPUTS_JSON OUTPUT_JSON');
  const input = record(parseJson(readFileSync(inputFile), 'factory inputs'), 'factory inputs');
  const spec = compileSpec(path.join(root, 'etherplan/bridge-factory'), stringField(input.workspace, 'workspace'), [
    '--var-file',
    stringField(input.varFile, 'varFile'),
  ]);
  for (const contract of spec.contracts) contract.creationProofMode = 'pinned-runtime';
  const pins = await computeFeaturePins(spec, l1Rpc());
  const pin = (id: string) => {
    const value = pins[id];
    requireValue(value, `Missing factory pin ${id}`);
    return value;
  };
  const keyNames = ['frozen_notes_refund', 'frozen_deposits_refund', 'unprocessed_deposit_refund'];
  const bindings = {
    environment: input.environment,
    bridgeFactoryId: input.bridgeFactoryId,
    sourceCommit: cleanCommit(),
    rollupVersion: input.rollupVersion,
    rollup: input.rollup,
    owner: input.owner,
    teeRegistry: pin('teeRegistry').address,
    teeRegistryCodeHash: pin('teeRegistry').codeHash,
    portalFactory: pin('portalFactory').address,
    portalFactoryCodeHash: pin('portalFactory').codeHash,
    ...Object.fromEntries(
      verifierFields.map((key, index) => [
        key,
        pin(['frozenNotesVerifier', 'frozenDepositsVerifier', 'unprocessedDepositVerifier'][index]!).address,
      ]),
    ),
    ...Object.fromEntries(
      keyFields.map((key, index) => [
        key,
        sha256(readFileSync(path.join(root, 'dist/refund_verifiers/keys', keyNames[index]!, 'vk'))),
      ]),
    ),
  };
  writeFileSync(requireIgnoredOutput(destination, 'Factory prediction'), `${JSON.stringify(bindings)}\n`, {
    mode: 0o600,
  });
  console.log(JSON.stringify(bindings));
}
