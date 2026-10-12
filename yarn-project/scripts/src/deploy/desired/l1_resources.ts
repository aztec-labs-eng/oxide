import { DEPOSIT_SWEEP_FEE, METADATA_UPDATE_SWEEP_FEE, REGISTRATION_SWEEP_FEE } from '@oxide/l1-contracts';

import { type Address, type Hex, type PublicClient, keccak256, parseAbi } from 'viem';
import type { z } from 'zod';

import {
  CREATE2_DEPLOYER,
  CREATE2_DEPLOYER_CODE_HASH,
  type PredictedTuple,
  TOKEN_NODES,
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
  plainWithdrawalExecutor: ['portal'],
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
      ...(i.chainId === '1' ? { ETH_USD_FEED: i.priceFeed } : { TESTNET_TOKEN: i.fundingToken }),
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
    plainWithdrawalExecutor: { PORTAL: a.portal, ASSET: i.token },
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

/** One token of a label: its tuple, and the resources outside the tuple that each of its nodes depends on. */
export interface TokenTuple {
  name: string;
  inputs: TupleInputs;
  predicted: PredictedTuple;
  /** The token's L2 token. The portal stores it as an immutable. */
  l2Token: Hex;
  network: RollupImmutables;
  existing?: Partial<Record<TupleNode, z.infer<typeof ExistingTupleContractSchema>>>;
  bindingWrites?: string[];
  externalDependencies: Record<TupleNode, string[]>;
}

/**
 * Adds the label's tuple: the nodes every token shares once, from the first token, and the nodes of each token. The
 * tokens predict the shared nodes alike, because those take only the label's inputs. Returns the ids of every contract
 * and binding, the factory the L2 tokens wait for, and each token's own ids.
 */
export function addL1Resources(
  resources: Resources,
  options: {
    version: string;
    tokens: TokenTuple[];
    client: PublicClient;
    signer: Json;
    clients: () => Promise<TupleClients>;
    sipaFactoryId: string;
    readOnlySipaFactory?: boolean;
  },
): {
  ids: string[];
  portalFactory?: string;
  tokens: Map<string, { contracts: Record<TupleNode, string>; bindings: string[] }>;
} {
  const { client } = options;
  const [first, ...others] = options.tokens;
  if (!first) {
    throw new Error(`Label ${options.version} has no token.`);
  }
  const factory = resources.add({
    declaration: {
      id: 'external/create2-deployer',
      kind: 'external',
      operation: 'read',
      dependencies: [],
      inputs: { chainId: first.inputs.chainId, address: CREATE2_DEPLOYER, codeHash: CREATE2_DEPLOYER_CODE_HASH },
    },
    observe: () => observeContract(client, CREATE2_DEPLOYER, {}, CREATE2_DEPLOYER_CODE_HASH),
  });
  const contractId = (token: TokenTuple, node: TupleNode) =>
    `l1/${node}/${token.predicted.addresses[node].toLowerCase()}`;
  const sharedNodes = TUPLE_NODES.filter(node => !TOKEN_NODES.has(node) && first.predicted.addresses[node]);
  for (const token of others) {
    for (const node of sharedNodes) {
      if (token.predicted.addresses[node]?.toLowerCase() !== first.predicted.addresses[node].toLowerCase()) {
        throw new Error(`Label ${options.version}: token ${token.name} predicts another ${node} than ${first.name}.`);
      }
    }
  }
  const shared = Object.fromEntries(sharedNodes.map(node => [node, contractId(first, node)])) as Record<
    TupleNode,
    string
  >;
  const addContract = (token: TokenTuple, node: TupleNode, contracts: Record<TupleNode, string>) => {
    const { inputs: i, predicted: p } = token;
    const existing = token.existing?.[node];
    if (p.given.includes(node) && !existing) {
      throw new Error(`Existing ${node} needs a checked runtime code hash.`);
    }
    const expected = { ...tupleImmutables(i, p, token.network, token.l2Token)[node], ...existing?.checks };
    resources.add({
      declaration: {
        id: contracts[node],
        kind: existing ? 'external' : 'l1-contract',
        operation: existing ? 'read' : 'converge',
        dependencies: [
          ...token.externalDependencies[node],
          ...(existing ? [] : [factory]),
          ...L1_DEPENDENCIES[node].filter(dep => p.addresses[dep]).map(dep => contracts[dep]),
        ].sort(),
        inputs: {
          chainId: i.chainId,
          address: p.addresses[node].toLowerCase(),
          ...(existing
            ? { codeHash: existing.codeHash }
            : { salt: p.salts[node], initcodeHash: keccak256(p.initcodes[node]) }),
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
        // One factory deploys every token's portal, so each portal is checked against it.
        for (const checked of options.tokens) {
          const mismatch = await factoryPortalMismatch(client, checked.inputs, checked.predicted.addresses);
          if (mismatch) {
            return { ...observed, blocked: mismatch };
          }
        }
        return observed;
      },
      ...(existing
        ? {}
        : {
            apply: async () => {
              const clients = await options.clients();
              await (node === 'portal'
                ? applyPortal(clients, i, token.l2Token, p.addresses)
                : applyTupleContract(clients, p, node));
            },
          }),
    });
  };
  for (const node of sharedNodes) {
    addContract(first, node, shared);
  }
  const ids = [...Object.values(shared)];
  const tokens = new Map<string, { contracts: Record<TupleNode, string>; bindings: string[] }>();
  for (const token of options.tokens) {
    const tokenNodes = TUPLE_NODES.filter(node => TOKEN_NODES.has(node) && token.predicted.addresses[node]);
    const contracts = {
      ...shared,
      ...Object.fromEntries(tokenNodes.map(node => [node, contractId(token, node)])),
    } as Record<TupleNode, string>;
    for (const node of tokenNodes) {
      addContract(token, node, contracts);
    }
    const bindings = addBindings(resources, options, token, contracts);
    tokens.set(token.name, { contracts, bindings });
    ids.push(...tokenNodes.map(node => contracts[node]), ...bindings);
  }
  return { ids, portalFactory: shared.portalFactory, tokens };
}

function addBindings(
  resources: Resources,
  options: Parameters<typeof addL1Resources>[1],
  token: TokenTuple,
  contracts: Record<TupleNode, string>,
): string[] {
  const { client } = options;
  const { inputs: i, predicted: p } = token;
  const calls = tupleBindingCalls(i, p.addresses);
  const id = (name: string) =>
    `labels/${i.version}/tokens/${token.name}/bindings/${name.replaceAll(' ', '-').replaceAll('=', 'to').replaceAll('(', '.').replaceAll(')', '')}`;
  for (const name of token.bindingWrites ?? []) {
    if (!calls.some(call => call.name === name)) {
      throw new Error(`Unknown tuple binding write ${name}.`);
    }
  }
  return calls.map(call => {
    const reusedTarget = Object.values(token.existing ?? {}).some(
      contract => contract.address.toLowerCase() === call.address.toLowerCase(),
    );
    const readOnly =
      (reusedTarget || (call.functionName === 'bless' && options.readOnlySipaFactory)) &&
      !token.bindingWrites?.includes(call.name);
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
}
