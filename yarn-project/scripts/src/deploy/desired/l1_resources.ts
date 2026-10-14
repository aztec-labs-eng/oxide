import { DEPOSIT_SWEEP_FEE, METADATA_UPDATE_SWEEP_FEE, REGISTRATION_SWEEP_FEE } from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, keccak256, parseAbi } from 'viem';
import type { z } from 'zod';

import {
  CREATE2_DEPLOYER,
  CREATE2_DEPLOYER_CODE_HASH,
  CREATED_BY,
  type PredictedTuple,
  TUPLE_NODES,
  type TupleClients,
  type TupleInputs,
  type TupleNode,
  applyPortal,
  applyTupleBinding,
  applyTupleContract,
  bindingCalldata,
  factoryPortalMismatch,
  readBindings,
  tupleBindingCalls,
} from './l1_tuple.js';
import type { Json, Observation } from './plan.js';
import type { Resources } from './resources.js';
import type { ExistingTupleContractSchema } from './spec.js';

export const L1_DEPENDENCIES: Record<TupleNode, TupleNode[]> = {
  frozenNotesRelationsLib: [],
  frozenDepositRelationsLib: [],
  unprocessedDepositRelationsLib: [],
  frozenNotes: ['frozenNotesRelationsLib'],
  frozenDeposit: ['frozenDepositRelationsLib'],
  unprocessedDeposit: ['unprocessedDepositRelationsLib'],
  operationExecutor: [],
  fpcFunder: [],
  portalFactory: ['frozenNotes', 'frozenDeposit', 'unprocessedDeposit'],
  portal: ['portalFactory', 'frozenNotes', 'frozenDeposit', 'unprocessedDeposit'],
  depositSIPAImplementation: ['portal'],
  registrationSIPAImplementation: ['portal'],
  updateMetadataSIPAImplementation: ['portal'],
  firstProverProofSubmitter: [],
  depositSubsidy: ['portal'],
  plainWithdrawalExecutor: ['portal', 'fpcFunder'],
  withdrawalSubsidy: ['portal', 'plainWithdrawalExecutor'],
  proverSubsidy: ['portal'],
};

export interface RollupImmutables {
  inbox: Address;
  outbox: Address;
  feeAsset: Address;
  feeAssetPortal: Address;
  tokenDecimals: number;
}

export function tupleImmutables(
  i: TupleInputs,
  p: PredictedTuple,
  network: RollupImmutables,
  l2Token: Hex,
): Record<TupleNode, Record<string, string>> {
  const a = p.addresses;
  const subsidy = {
    PORTAL: a.portal,
    TOKEN: i.token,
    TOKEN_DECIMALS: String(network.tokenDecimals),
    PRICE_FEED: i.priceFeed,
  };
  return {
    frozenNotesRelationsLib: {},
    frozenDepositRelationsLib: {},
    unprocessedDepositRelationsLib: {},
    frozenNotes: {},
    frozenDeposit: {},
    unprocessedDeposit: {},
    operationExecutor: {},
    fpcFunder: {
      FEE_ASSET: network.feeAsset,
      FEE_JUICE_PORTAL: network.feeAssetPortal,
      L2_BENEFICIARY: i.fpcBeneficiary,
      ...(i.chainId === '1' ? { ETH_USD_FEED: i.priceFeed } : { TESTNET_TOKEN: i.token }),
    },
    depositSIPAImplementation: { PORTAL: a.portal, DEPOSIT_FEE: String(DEPOSIT_SWEEP_FEE) },
    registrationSIPAImplementation: {
      PORTAL: a.portal,
      NAME_REGISTRY: i.nameRegistry,
      DEPOSIT_FEE: String(REGISTRATION_SWEEP_FEE),
    },
    updateMetadataSIPAImplementation: {
      PORTAL: a.portal,
      NAME_REGISTRY: i.nameRegistry,
      DEPOSIT_FEE: String(METADATA_UPDATE_SWEEP_FEE),
    },
    firstProverProofSubmitter: { ROLLUP: i.rollup },
    portalFactory: {
      TEE_REGISTRY: i.teeRegistry,
      REGISTRY: i.registry,
      ROLLUP_VERSION: String(i.rollupVersion),
      FROZEN_NOTES_REFUND_VERIFIER: a.frozenNotes,
      FROZEN_DEPOSIT_REFUND_VERIFIER: a.frozenDeposit,
      UNPROCESSED_DEPOSIT_REFUND_VERIFIER: a.unprocessedDeposit,
    },
    portal: {
      UNDERLYING: i.token,
      INBOX: network.inbox,
      OUTBOX: network.outbox,
      ROLLUP: i.rollup,
      REGISTRY: i.registry,
      FROZEN_NOTES_REFUND_VERIFIER: a.frozenNotes,
      FROZEN_DEPOSIT_REFUND_VERIFIER: a.frozenDeposit,
      UNPROCESSED_DEPOSIT_REFUND_VERIFIER: a.unprocessedDeposit,
      TEE_REGISTRY: i.teeRegistry,
      ROLLUP_VERSION: String(i.rollupVersion),
      TX_AMOUNT_CAP: String(i.txAmountCap),
      RATE: String(i.rate),
      GLOBAL_LIMIT: String(i.globalLimit),
      L2_TOKEN: l2Token,
    },
    depositSubsidy: { ...subsidy, SIPA_FACTORY: i.sipaFactory },
    plainWithdrawalExecutor: {
      PORTAL: a.portal,
      ASSET: i.token,
      FEE: String(i.plainWithdrawalExecutorFee),
      BENEFICIARY: a.fpcFunder,
      SUBSIDY: a.withdrawalSubsidy,
    },
    withdrawalSubsidy: {
      EXECUTOR: a.plainWithdrawalExecutor,
      TOKEN: i.token,
      TOKEN_DECIMALS: String(network.tokenDecimals),
      PRICE_FEED: i.priceFeed,
    },
    proverSubsidy: { PORTAL: a.portal, TOKEN: i.token },
  };
}

export async function observeContract(
  client: PublicClient,
  address: Address,
  expected: Record<string, string>,
  expectedCodeHash?: Hex,
): Promise<Observation> {
  const code = await client.getCode({ address });
  const codeHash = code && code !== '0x' ? keccak256(code) : null;
  const actual: Record<string, string> = {};
  if (codeHash) {
    for (const [name, value] of Object.entries(expected)) {
      const type = value.startsWith('0x') ? (value.length === 42 ? 'address' : 'bytes32') : 'uint256';
      const abi = parseAbi([`function ${name}() view returns (${type})`]);
      actual[name] = String(await client.readContract({ address, abi, functionName: name })).toLowerCase();
    }
  }
  const mismatches = Object.keys(expected).filter(key => codeHash && actual[key] !== expected[key].toLowerCase());
  if (codeHash && expectedCodeHash && codeHash !== expectedCodeHash) {
    mismatches.push('runtime code');
  }
  return {
    state: { codeHash, immutables: actual },
    complete: Boolean(codeHash) && !mismatches.length,
    ...(mismatches.length ? { blocked: `Contract ${address} differs at ${mismatches.join(', ')}.` } : {}),
    delta: codeHash ? { address, verify: expected } : { deploy: address, immutables: expected },
  };
}

export function addL1Resources(
  resources: Resources,
  options: {
    existing?: Partial<Record<TupleNode, z.infer<typeof ExistingTupleContractSchema>>>;
    bindingWrites?: string[];
    inputs: TupleInputs;
    /** The label's L2 token. The portal stores it as an immutable. */
    l2Token: Hex;
    predicted: PredictedTuple;
    network: RollupImmutables;
    client: PublicClient;
    signer: Json;
    clients: () => Promise<TupleClients>;
    externalDependencies: Record<TupleNode, string[]>;
    sipaFactoryId: string;
    readOnlySipaFactory?: boolean;
  },
): { contracts: Record<TupleNode, string>; bindings: string[] } {
  const { inputs: i, predicted: p, client } = options;
  const factory = resources.add({
    declaration: {
      id: 'external/create2-deployer',
      kind: 'external',
      operation: 'read',
      dependencies: [],
      inputs: { chainId: i.chainId, address: CREATE2_DEPLOYER, codeHash: CREATE2_DEPLOYER_CODE_HASH },
    },
    observe: () => observeContract(client, CREATE2_DEPLOYER, {}, CREATE2_DEPLOYER_CODE_HASH),
  });
  const nodes = TUPLE_NODES.filter(node => p.addresses[node]);
  const contracts = Object.fromEntries(
    nodes.map(node => [node, `l1/${node}/${p.addresses[node].toLowerCase()}`]),
  ) as Record<TupleNode, string>;
  const immutables = tupleImmutables(i, p, options.network, options.l2Token);
  for (const node of nodes) {
    const existing = options.existing?.[node];
    if (p.given.includes(node) && !existing) {
      throw new Error(`Existing ${node} needs a checked runtime code hash.`);
    }
    const expected = { ...immutables[node], ...existing?.checks };
    const creator = CREATED_BY[node];
    const identity: Record<string, string> = existing
      ? { codeHash: existing.codeHash }
      : creator
        ? { creator: p.addresses[creator].toLowerCase(), initcodeHash: keccak256(p.initcodes[node]) }
        : { salt: p.salts[node], initcodeHash: keccak256(p.initcodes[node]) };
    resources.add({
      declaration: {
        id: contracts[node],
        kind: existing ? 'external' : 'l1-contract',
        operation: existing ? 'read' : 'converge',
        dependencies: [
          ...options.externalDependencies[node],
          ...(existing || creator ? [] : [factory]),
          ...L1_DEPENDENCIES[node].filter(dep => p.addresses[dep]).map(dep => contracts[dep]),
        ].sort(),
        inputs: {
          chainId: i.chainId,
          address: p.addresses[node].toLowerCase(),
          ...identity,
          immutables: expected,
          signer: options.signer,
        },
      },
      observe: async () => {
        const observed = await observeContract(
          client,
          p.addresses[node],
          expected,
          existing?.codeHash as Hex | undefined,
        );
        if (node !== 'portalFactory' || !observed.complete) {
          return observed;
        }
        const mismatch = await factoryPortalMismatch(client, i, p.addresses);
        return mismatch ? { ...observed, blocked: mismatch } : observed;
      },
      ...(existing
        ? {}
        : {
            apply: async () => {
              const clients = await options.clients();
              await (node === 'portal'
                ? applyPortal(clients, i, options.l2Token, p.addresses)
                : applyTupleContract(clients, p, node));
            },
          }),
    });
  }
  const calls = tupleBindingCalls(i, p.addresses);
  const id = (name: string) =>
    `labels/${i.version}/bindings/${name.replaceAll(' ', '-').replaceAll('=', 'to').replaceAll('(', '.').replaceAll(')', '')}`;
  for (const name of options.bindingWrites ?? []) {
    if (!calls.some(call => call.name === name)) {
      throw new Error(`Unknown tuple binding write ${name}.`);
    }
  }
  const bindings = calls.map(call => {
    const reusedTarget = Object.values(options.existing ?? {}).some(
      contract => contract.address.toLowerCase() === call.address.toLowerCase(),
    );
    const readOnly =
      (reusedTarget || (call.functionName === 'bless' && options.readOnlySipaFactory)) &&
      !options.bindingWrites?.includes(call.name);
    return resources.add({
      declaration: {
        id: id(call.name),
        kind: readOnly ? 'external' : 'l1-binding',
        operation: readOnly ? 'read' : 'converge',
        dependencies: [
          ...call.dependencies.map(dep => contracts[dep]),
          ...call.after.map(id),
          ...(call.functionName === 'bless' ? [options.sipaFactoryId] : []),
        ].sort(),
        inputs: {
          chainId: i.chainId,
          target: call.address.toLowerCase(),
          calldata: bindingCalldata(call),
          signer: options.signer,
        },
      },
      observe: async () => {
        const status = (await readBindings(client, i, p.addresses)).find(b => b.name === call.name)!;
        return {
          state: status.observed,
          ...(status.observed === null
            ? {
                recoveryAfter: call.dependencies.map(dep => contracts[dep]),
                recoveryStates: [
                  call.functionName === 'setDepositConfig'
                    ? ['0', '0', '0', '0', '0']
                    : call.functionName === 'setFlowPricing'
                      ? ['startPriceWei=0', 'maxSubsidy=0']
                      : call.functionName === 'setSubsidy'
                        ? '0'
                        : i.owner.toLowerCase(),
                ],
              }
            : {}),
          complete: status.done,
          ...(status.blocked &&
          !(
            call.functionName === 'bless' &&
            status.blocked === 'The SIPA factory holds no code.' &&
            options.sipaFactoryId.startsWith('environment/contracts/')
          )
            ? { blocked: status.blocked }
            : {}),
          delta: { call: call.name, target: call.address },
        };
      },
      ...(readOnly
        ? {}
        : {
            apply: async () => {
              await applyTupleBinding(await options.clients(), i, p.addresses, call.name);
            },
          }),
    });
  });
  return { contracts, bindings };
}
