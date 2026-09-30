// The Sky layer: the L1 contracts of a Sky deployment that the generic pipeline cannot build.
//
// A Sky deployment is an ordinary managed label whose portal holds sUSDS. The pipeline builds everything it always
// builds for a label: the relation libraries and the refund verifiers, the operation executor, the SIPA
// implementations, the deposit subsidy, the prover subsidy, the first-prover proof submitter, the L2 token and the
// Broadcaster, the fleet and the manifest entry. This layer builds only what the pipeline has no shape for:
//
//   1. on a chain that is not mainnet, the stand-ins for the Sky route: a test USDS token, `MockSUsds` and
//      `MockDaiUsds`;
//   2. the sUSDS portal, an unmodified `OxidePortal` whose underlying is sUSDS and whose FPC funding cut is zero;
//   3. `SkyWithdrawalExecutor`, which converts the shares of a withdrawal to DAI and pays in DAI;
//   4. the withdrawal subsidy, an unmodified `WithdrawalSubsidy` built with the DAI portal, so that it pays DAI;
//   5. `SkyEscrowFactory`, which deploys and runs the escrows of stakes and unstakes; and
//   6. `MultiPortalProofSubmitter`, which captures the first prover on the DAI portal and on the sUSDS portal.
//
// The operator binds the sUSDS portal, the Sky executor and the withdrawal subsidy into the label as `existing`
// contracts with `checks`, together with the FPC funder of the DAI deployment. `sky_label.ts` writes that fragment.
// The escrow factory and the multi-portal submitter are not tuple nodes and are not in the manifest.
//
// Every contract goes through the same CREATE2 deployer the pipeline uses, so an address is a pure function of a
// salt and an initcode and the operator can write the label before anything is on chain.
import type { ExtendedViemWalletClient, ViemClient } from '@aztec/ethereum/types';
import { TestERC20Abi } from '@aztec/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec/l1-artifacts/TestERC20Bytecode';

import { MockDaiUsdsAbi, MockDaiUsdsBytecode } from '@oxide/l1-contracts/abis/MockDaiUsds.js';
import { MockSUsdsAbi, MockSUsdsBytecode } from '@oxide/l1-contracts/abis/MockSUsds.js';
import {
  MultiPortalProofSubmitterAbi,
  MultiPortalProofSubmitterBytecode,
} from '@oxide/l1-contracts/abis/MultiPortalProofSubmitter.js';
import { OxidePortalAbi, OxidePortalBytecode } from '@oxide/l1-contracts/abis/OxidePortal.js';
import { SkyEscrowFactoryAbi, SkyEscrowFactoryBytecode } from '@oxide/l1-contracts/abis/SkyEscrowFactory.js';
import {
  SkyWithdrawalExecutorAbi,
  SkyWithdrawalExecutorBytecode,
} from '@oxide/l1-contracts/abis/SkyWithdrawalExecutor.js';
import { WithdrawalSubsidyAbi, WithdrawalSubsidyBytecode } from '@oxide/l1-contracts/abis/WithdrawalSubsidy.js';

import {
  type Abi,
  type Address,
  type Hex,
  concatHex,
  encodeDeployData,
  getContractAddress,
  keccak256,
  parseAbi,
  stringToHex,
} from 'viem';

import { MAINNET_SKY } from '../sky_tokens.js';

/** The canonical deterministic deployment proxy, the same one the pipeline's tuple deploys through. */
export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';

/** The chain that holds the real Sky route. Every other chain gets the mock route this layer deploys. */
export const MAINNET_CHAIN_ID = 1n;

/**
 * The sUSDS portal takes no FPC cut. Only the DAI portal takes cuts: a stake pays its withdrawal cut and an unstake
 * pays its deposit cut.
 */
export const SUSDS_PORTAL_FPC_FUNDING_CUT = 0n;

/**
 * The stand-ins for the Sky route on a chain that has no Sky. They are deployed with the layer, so the route is as
 * deterministic as the rest of it.
 */
export const SKY_MOCK_NODES = ['usds', 'sUsds', 'daiUsds'] as const;
export type SkyMockNode = (typeof SKY_MOCK_NODES)[number];

/**
 * The Sky contracts, in dependency order. The sUSDS portal comes first, because the executor reads it in its
 * constructor; the subsidy then reads the executor, and the escrow factory reads both portals and the executor.
 */
export const SKY_CORE_NODES = [
  'sUsdsPortal',
  'skyWithdrawalExecutor',
  'withdrawalSubsidy',
  'skyEscrowFactory',
  'multiPortalProofSubmitter',
] as const;
export type SkyCoreNode = (typeof SKY_CORE_NODES)[number];

export const SKY_LAYER_NODES = [...SKY_MOCK_NODES, ...SKY_CORE_NODES] as const;
export type SkyLayerNode = (typeof SKY_LAYER_NODES)[number];

/** A value per node. The mock route exists on every chain except mainnet, so those entries are optional. */
export type SkyLayerMap<T> = Record<SkyCoreNode, T> & Partial<Record<SkyMockNode, T>>;

/** The nodes this chain deploys: mainnet takes the real Sky route, every other chain builds one. */
export function skyLayerNodes(chainId: bigint): readonly SkyLayerNode[] {
  return chainId === MAINNET_CHAIN_ID ? SKY_CORE_NODES : SKY_LAYER_NODES;
}

/** The token hops of the Sky route, as viem addresses. `MAINNET_SKY` converts into this shape. */
export interface SkyRouteAddresses {
  dai: Address;
  usds: Address;
  sUsds: Address;
  daiUsds: Address;
}

/** The three refund verifiers the sUSDS portal holds. The pipeline's plan prints them before they exist. */
export interface SkyRefundVerifiers {
  frozenNotes: Address;
  frozenDeposit: Address;
  unprocessedDeposit: Address;
}

/** What the operator must decide before the Sky layer has an address. Nothing here is read from a chain. */
export interface SkyLayerInputs {
  /** The chain this layer is deployed on. It selects the real Sky route or the mock one. */
  chainId: bigint;
  /** The token of the deployment environment, which is DAI. Every relayer payout of the Sky deployment is DAI. */
  dai: Address;
  /** The portal of the DAI deployment. The withdrawal subsidy reads its token from it, and the escrows of an
   *  unstake deposit into it. */
  daiPortal: Address;
  /** The FPC funder of the DAI deployment. The label binds it, so both labels fund one fee-payment contract. The
   *  sUSDS portal names it, but its cut is zero, so it sends the funder nothing. */
  fpcFunder: Address;
  /** The `Caps` refill rate of the sUSDS portal, in sUSDS shares per second. */
  rate: bigint;
  /** The `Caps` ceiling of the sUSDS portal, in sUSDS shares. */
  globalLimit: bigint;
  /** The owner of the sUSDS portal, the withdrawal subsidy, the multi-portal submitter and the mock route. It must
   *  be the label's owner, so the pipeline can run `initialize` and the owner bindings on the contracts it binds. */
  owner: Address;
  /** The Aztec registry, which the sUSDS portal's constructor asks for the rollup of its version. */
  registry: Address;
  /** The rollup of {@link SkyLayerInputs.rollupVersion}. The registry answers with it, the label checks the portal
   *  against it, and the multi-portal submitter submits proofs to it. */
  rollup: Address;
  rollupVersion: bigint;
  certManager: Address;
  nitroValidator: Address;
  verifiers: SkyRefundVerifiers;
  /** The ETH/USD feed the withdrawal subsidy prices gas with. */
  priceFeed: Address;
  /** The salt prefix every node of this layer is deployed under, for example `staging/sky-1`. */
  saltNamespace: string;
}

export interface SkyLayerPrediction {
  inputs: SkyLayerInputs;
  /** The nodes this chain deploys, in the order they are deployed. */
  nodes: readonly SkyLayerNode[];
  /** The route the Sky contracts are built with: the real one on mainnet, the predicted mocks elsewhere. */
  route: SkyRouteAddresses;
  addresses: SkyLayerMap<Address>;
  salts: SkyLayerMap<Hex>;
  initcodes: SkyLayerMap<Hex>;
}

/**
 * What the layer reads from the environment it is deployed into: the rollup the registry answers with for the
 * layer's rollup version, and the runtime code hash of the DAI deployment's FPC funder, which the label binds.
 */
export interface SkyLayerEnvironment {
  rollup: Address;
  fpcFunder: { codeHash: Hex };
}

/** A prediction with the runtime code hash of each node and the environment the label is written against. */
export interface SkyLayerSnapshot {
  prediction: SkyLayerPrediction;
  codeHashes: SkyLayerMap<Hex>;
  environment: SkyLayerEnvironment;
}

/** The mainnet Sky route in viem form, so a caller that takes no route gets the same one the fork test pins. */
export const MAINNET_SKY_ADDRESSES: SkyRouteAddresses = {
  dai: MAINNET_SKY.dai.toString() as Address,
  usds: MAINNET_SKY.usds.toString() as Address,
  sUsds: MAINNET_SKY.sUsds.toString() as Address,
  daiUsds: MAINNET_SKY.daiUsds.toString() as Address,
};

function checkInputs(inputs: SkyLayerInputs): void {
  if (!inputs.saltNamespace) {
    throw new Error('the Sky layer needs a salt namespace, so two deployments cannot collide.');
  }
  if (inputs.chainId === MAINNET_CHAIN_ID && inputs.dai.toLowerCase() !== MAINNET_SKY_ADDRESSES.dai.toLowerCase()) {
    throw new Error(`on mainnet the Sky route takes ${MAINNET_SKY_ADDRESSES.dai} as DAI, not ${inputs.dai}.`);
  }
}

/** The salt of one node. Mirrors `tupleSalt` in the pipeline: a namespace and the node name, hashed. */
export function skyLayerSalt(saltNamespace: string, node: SkyLayerNode): Hex {
  return keccak256(stringToHex(`${saltNamespace}/${node}`));
}

function deployData(abi: Abi, bytecode: Hex, args: readonly unknown[]): Hex {
  return encodeDeployData({ abi, bytecode, args } as never);
}

/** The route the Sky contracts are built with, given the mock addresses predicted before them. */
export function skyLayerRoute(i: SkyLayerInputs, a: Partial<SkyLayerMap<Address>>): SkyRouteAddresses {
  if (i.chainId === MAINNET_CHAIN_ID) {
    return MAINNET_SKY_ADDRESSES;
  }
  const need = (n: SkyMockNode): Address => {
    const address = a[n];
    if (!address) {
      throw new Error(`the mock Sky route needs ${n}, which is not predicted yet.`);
    }
    return address;
  };
  return { dai: i.dai, usds: need('usds'), sUsds: need('sUsds'), daiUsds: need('daiUsds') };
}

/** The creation code of one node, given the addresses of the nodes before it. */
export function skyLayerInitcode(node: SkyLayerNode, i: SkyLayerInputs, a: Partial<SkyLayerMap<Address>>): Hex {
  const need = (n: SkyLayerNode): Address => {
    const address = a[n];
    if (!address) {
      throw new Error(`${node} needs ${n}, which is not predicted yet.`);
    }
    return address;
  };
  switch (node) {
    case 'usds':
      return deployData(TestERC20Abi as Abi, TestERC20Bytecode, ['USDS', 'USDS', i.owner]);
    case 'sUsds':
      return deployData(MockSUsdsAbi as Abi, MockSUsdsBytecode, [need('usds'), i.owner]);
    case 'daiUsds':
      return deployData(MockDaiUsdsAbi as Abi, MockDaiUsdsBytecode, [i.dai, need('usds'), i.owner]);
    case 'sUsdsPortal':
      // An unmodified `OxidePortal` whose underlying is sUSDS. Its constructor stores the three refund verifiers
      // and calls nothing on them, so this node can be deployed before the pipeline builds them.
      return deployData(OxidePortalAbi as Abi, OxidePortalBytecode, [
        i.owner,
        { funder: i.fpcFunder, cut: SUSDS_PORTAL_FPC_FUNDING_CUT },
        i.certManager,
        i.nitroValidator,
        skyLayerRoute(i, a).sUsds,
        i.registry,
        i.rollupVersion,
        {
          frozenNotes: i.verifiers.frozenNotes,
          frozenDeposit: i.verifiers.frozenDeposit,
          unprocessedDeposit: i.verifiers.unprocessedDeposit,
        },
        i.rate,
        i.globalLimit,
      ]);
    case 'skyWithdrawalExecutor':
      return deployData(SkyWithdrawalExecutorAbi as Abi, SkyWithdrawalExecutorBytecode, [
        need('sUsdsPortal'),
        skyLayerRoute(i, a),
      ]);
    case 'withdrawalSubsidy':
      // The subsidy reads its token from the portal argument, and it must pay DAI, so it is built with the DAI
      // portal. Its executor is the Sky executor, which is what it checks `paySubsidy` against.
      return deployData(WithdrawalSubsidyAbi as Abi, WithdrawalSubsidyBytecode, [
        i.owner,
        i.daiPortal,
        need('skyWithdrawalExecutor'),
        i.priceFeed,
      ]);
    case 'skyEscrowFactory':
      return deployData(SkyEscrowFactoryAbi as Abi, SkyEscrowFactoryBytecode, [
        skyLayerRoute(i, a),
        i.daiPortal,
        need('sUsdsPortal'),
        need('skyWithdrawalExecutor'),
      ]);
    case 'multiPortalProofSubmitter':
      return deployData(MultiPortalProofSubmitterAbi as Abi, MultiPortalProofSubmitterBytecode, [i.rollup, i.owner]);
  }
}

/** Every address the Sky layer will have. Pure: no chain read, so an operator can write the label first. */
export function predictSkyLayer(inputs: SkyLayerInputs): SkyLayerPrediction {
  checkInputs(inputs);
  const nodes = skyLayerNodes(inputs.chainId);
  const addresses: Partial<SkyLayerMap<Address>> = {};
  const salts: Partial<SkyLayerMap<Hex>> = {};
  const initcodes: Partial<SkyLayerMap<Hex>> = {};
  for (const node of nodes) {
    const salt = skyLayerSalt(inputs.saltNamespace, node);
    const initcode = skyLayerInitcode(node, inputs, addresses);
    salts[node] = salt;
    initcodes[node] = initcode;
    addresses[node] = getContractAddress({ opcode: 'CREATE2', from: CREATE2_DEPLOYER, salt, bytecode: initcode });
  }
  return {
    inputs,
    nodes,
    route: skyLayerRoute(inputs, addresses),
    addresses: addresses as SkyLayerMap<Address>,
    salts: salts as SkyLayerMap<Hex>,
    initcodes: initcodes as SkyLayerMap<Hex>,
  };
}

/**
 * The immutables each node is read back against, in the names and value formats `tupleImmutables` uses. Only what a
 * prediction already holds: the portal's rollup, inbox and outbox come from the registry, and the token decimals
 * from the token, so those are read with the environment and checked by the label instead.
 */
export function skyLayerReadback(p: SkyLayerPrediction): Partial<Record<SkyLayerNode, Record<string, string>>> {
  const i = p.inputs;
  const a = p.addresses;
  const r = p.route;
  return {
    usds: {},
    sUsds: { USDS: r.usds },
    daiUsds: { DAI: r.dai, USDS: r.usds },
    sUsdsPortal: {
      UNDERLYING: r.sUsds,
      REGISTRY: i.registry,
      ROLLUP_VERSION: String(i.rollupVersion),
      FROZEN_NOTES_REFUND_VERIFIER: i.verifiers.frozenNotes,
      FROZEN_DEPOSIT_REFUND_VERIFIER: i.verifiers.frozenDeposit,
      UNPROCESSED_DEPOSIT_REFUND_VERIFIER: i.verifiers.unprocessedDeposit,
      TEE_CERT_MANAGER: i.certManager,
      TEE_NITRO_VALIDATOR: i.nitroValidator,
      FPC_FUNDER: i.fpcFunder,
      FPC_FUNDING_CUT: String(SUSDS_PORTAL_FPC_FUNDING_CUT),
      RATE: String(i.rate),
      GLOBAL_LIMIT: String(i.globalLimit),
    },
    skyWithdrawalExecutor: {
      PORTAL: a.sUsdsPortal,
      ASSET: r.dai,
      USDS: r.usds,
      SUSDS: r.sUsds,
      DAI_USDS: r.daiUsds,
    },
    withdrawalSubsidy: { EXECUTOR: a.skyWithdrawalExecutor, TOKEN: r.dai, PRICE_FEED: i.priceFeed },
    skyEscrowFactory: {
      DAI: r.dai,
      SUSDS: r.sUsds,
      DAI_PORTAL: i.daiPortal,
      SUSDS_PORTAL: a.sUsdsPortal,
      SKY_EXECUTOR: a.skyWithdrawalExecutor,
    },
    multiPortalProofSubmitter: { ROLLUP: i.rollup },
  };
}

const REGISTRY_ABI = parseAbi(['function getRollup(uint256 version) view returns (address)']);
const PORTAL_ABI = parseAbi([
  'function UNDERLYING() view returns (address)',
  'function ROLLUP() view returns (address)',
  'function ROLLUP_VERSION() view returns (uint256)',
]);

async function hasCode(client: ViemClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return code !== undefined && code !== '0x';
}

/**
 * The facts of the environment that the layer depends on. It refuses a registry that does not answer the layer's
 * rollup for its rollup version; a DAI portal whose underlying is not the DAI input, or which is on another rollup or
 * rollup version, because the escrow factory and the withdrawal subsidy are built against it and unstakes deposit
 * into it; and an FPC funder without code, because the label binds it.
 */
export async function readSkyLayerEnvironment(client: ViemClient, p: SkyLayerPrediction): Promise<SkyLayerEnvironment> {
  const i = p.inputs;
  const rollup = (await client.readContract({
    address: i.registry,
    abi: REGISTRY_ABI,
    functionName: 'getRollup',
    args: [i.rollupVersion],
  })) as Address;
  if (rollup.toLowerCase() !== i.rollup.toLowerCase()) {
    throw new Error(`the registry answers rollup ${rollup} for version ${i.rollupVersion}, not --rollup ${i.rollup}.`);
  }
  if (!(await hasCode(client, i.daiPortal))) {
    throw new Error(`the DAI portal ${i.daiPortal} holds no code; it is the DAI deployment's, so deploy that first.`);
  }
  const [daiPortalUnderlying, daiPortalRollup, daiPortalRollupVersion] = await Promise.all([
    client.readContract({ address: i.daiPortal, abi: PORTAL_ABI, functionName: 'UNDERLYING' }) as Promise<Address>,
    client.readContract({ address: i.daiPortal, abi: PORTAL_ABI, functionName: 'ROLLUP' }) as Promise<Address>,
    client.readContract({ address: i.daiPortal, abi: PORTAL_ABI, functionName: 'ROLLUP_VERSION' }) as Promise<bigint>,
  ]);
  if (daiPortalUnderlying.toLowerCase() !== i.dai.toLowerCase()) {
    throw new Error(`the DAI portal ${i.daiPortal} holds ${daiPortalUnderlying}, not the DAI ${i.dai}.`);
  }
  if (daiPortalRollup.toLowerCase() !== rollup.toLowerCase() || daiPortalRollupVersion !== i.rollupVersion) {
    throw new Error(
      `the DAI portal ${i.daiPortal} is on rollup ${daiPortalRollup} version ${daiPortalRollupVersion}, not on ` +
        `rollup ${rollup} version ${i.rollupVersion}, so unstakes would deposit into another rollup.`,
    );
  }
  const funderCode = await client.getCode({ address: i.fpcFunder });
  if (!funderCode || funderCode === '0x') {
    throw new Error(`the FPC funder ${i.fpcFunder} holds no code; it is the DAI deployment's, so deploy that first.`);
  }
  return { rollup, fpcFunder: { codeHash: keccak256(funderCode) } };
}

/**
 * A stand-in for the CREATE2 deployer, used only inside an `eth_call`. It runs the same `CREATE2` the real
 * deployer runs, from the same address and with the same salt, so the contract is built at exactly the predicted
 * address; it then returns that contract's runtime code instead of its address.
 *
 * The address matters: the escrow factory creates its implementation from its own address and keeps that address
 * as an immutable, so runtime code simulated at any other address is not the code the deployment leaves.
 *
 * Opcodes, in order: CALLDATASIZE, PUSH1 32, SWAP1, SUB, DUP1, PUSH1 32, PUSH1 0, CALLDATACOPY (the initcode,
 * which is the calldata after the 32-byte salt); PUSH1 0, CALLDATALOAD, SWAP1, PUSH1 0, PUSH1 0, CREATE2;
 * DUP1, EXTCODESIZE, SWAP1, DUP1, EXTCODESIZE, PUSH1 0, PUSH1 0, DUP4, EXTCODECOPY, POP, PUSH1 0, RETURN.
 */
const CODE_RETURNING_CREATE2_DEPLOYER: Hex = '0x36602090038060206000376000359060006000f5803b90803b60006000833c506000f3';

/**
 * The runtime code of each node. A node that is on chain is read back; a node that is not is simulated: the call
 * runs its CREATE2 through {@link CODE_RETURNING_CREATE2_DEPLOYER} at the deployer's own address, so immutables
 * that depend on the contract's own address come out right.
 *
 * Each constructor reads the contracts before it, so a node that is not on chain yet is put into the state
 * override of every simulation after it. Nothing outside this layer has to exist first except the contracts of the
 * environment: the registry the sUSDS portal asks for its rollup, the DAI token and portal, and the price feed. The
 * refund verifiers do not: the sUSDS portal stores their addresses and calls nothing on them.
 *
 * The escrow factory is the exception to the state override: its constructor creates the escrow implementation, and
 * the implementation reads the sUSDS portal and the executor. A later simulation never needs the implementation.
 */
export async function readSkyLayerCode(client: ViemClient, p: SkyLayerPrediction): Promise<SkyLayerMap<Hex>> {
  const code: Partial<SkyLayerMap<Hex>> = {};
  const overrides: Array<{ address: Address; code: Hex }> = [
    { address: CREATE2_DEPLOYER, code: CODE_RETURNING_CREATE2_DEPLOYER },
  ];
  for (const node of p.nodes) {
    const address = p.addresses[node]!;
    const deployed = await client.getCode({ address });
    if (deployed && deployed !== '0x') {
      code[node] = deployed;
    } else {
      const { data } = await client
        .call({
          to: CREATE2_DEPLOYER,
          data: concatHex([p.salts[node]!, p.initcodes[node]!]),
          stateOverride: overrides.map(o => ({ ...o })),
        })
        .catch((err: unknown) => {
          throw new Error(
            `the constructor of ${node} reverted while its runtime code was simulated. The contracts of the ` +
              `deployment environment must hold code: the registry, the DAI token, the DAI portal and the price ` +
              `feed. (${String(err)})`,
          );
        });
      if (!data || data === '0x') {
        throw new Error(`the constructor of ${node} returned no runtime code.`);
      }
      code[node] = data;
    }
    overrides.push({ address, code: code[node]! });
  }
  return code as SkyLayerMap<Hex>;
}

/** The keccak of each node's runtime code, which is the `codeHash` an `existing` label entry carries. */
export async function readSkyLayerCodeHashes(client: ViemClient, p: SkyLayerPrediction): Promise<SkyLayerMap<Hex>> {
  const code = await readSkyLayerCode(client, p);
  return Object.fromEntries(p.nodes.map(node => [node, keccak256(code[node]!)])) as SkyLayerMap<Hex>;
}

/** Read one immutable getter, typed from the shape of the value it is compared against. */
async function readImmutable(client: ViemClient, address: Address, name: string, expected: string): Promise<string> {
  const type = expected.startsWith('0x') ? (expected.length === 42 ? 'address' : 'bytes32') : 'uint256';
  const abi = parseAbi([`function ${name}() view returns (${type})`]);
  return String(await client.readContract({ address, abi, functionName: name })).toLowerCase();
}

/** Read every node back against what it was built with. Throws on the first contract that does not agree. */
export async function verifySkyLayer(client: ViemClient, p: SkyLayerPrediction): Promise<void> {
  const readback = skyLayerReadback(p);
  for (const node of p.nodes) {
    const address = p.addresses[node]!;
    for (const [name, expected] of Object.entries(readback[node] ?? {})) {
      const actual = await readImmutable(client, address, name, expected);
      if (actual !== expected.toLowerCase()) {
        throw new Error(`${node} at ${address} reports ${name}=${actual}, expected ${expected.toLowerCase()}.`);
      }
    }
  }
}

async function send(client: ExtendedViemWalletClient, request: Record<string, unknown>): Promise<void> {
  const hash = await client.writeContract(request as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`${String(request.functionName)} on ${String(request.address)} reverted in ${hash}.`);
  }
}

function signerIsOwner(client: ExtendedViemWalletClient, p: SkyLayerPrediction): boolean {
  return client.account?.address?.toLowerCase() === p.inputs.owner.toLowerCase();
}

/**
 * The mock converter mints both of its tokens, and `MockSUsds` mints USDS when it redeems, so both must be minters
 * of the test USDS. This layer owns the USDS it deployed, so it grants that itself when the signer is the owner. The
 * DAI side is the deployment environment's token, whose owner is not this command. {@link skyLayerNotes} tells the
 * operator about it.
 */
async function grantMockMinters(client: ExtendedViemWalletClient, p: SkyLayerPrediction): Promise<void> {
  const usds = p.addresses.usds;
  if (!usds || !signerIsOwner(client, p)) {
    return;
  }
  for (const minter of [p.addresses.daiUsds, p.addresses.sUsds]) {
    if (!minter) {
      continue;
    }
    const isMinter = await client.readContract({
      address: usds,
      abi: TestERC20Abi,
      functionName: 'minters',
      args: [minter],
    });
    if (!isMinter) {
      await send(client, { address: usds, abi: TestERC20Abi, functionName: 'addMinter', args: [minter] });
    }
  }
}

/**
 * Register the DAI portal and the sUSDS portal in the multi-portal submitter, so that one submission of a rollup
 * proof captures the first prover on both. Only the owner can add a portal.
 */
async function registerSubmitterPortals(client: ExtendedViemWalletClient, p: SkyLayerPrediction): Promise<void> {
  if (!signerIsOwner(client, p)) {
    return;
  }
  const submitter = p.addresses.multiPortalProofSubmitter;
  const owner = (await client.readContract({
    address: submitter,
    abi: MultiPortalProofSubmitterAbi,
    functionName: 'owner',
  })) as Address;
  if (owner.toLowerCase() !== p.inputs.owner.toLowerCase()) {
    return;
  }
  for (const portal of [p.inputs.daiPortal, p.addresses.sUsdsPortal]) {
    const registered = await client.readContract({
      address: submitter,
      abi: MultiPortalProofSubmitterAbi,
      functionName: '$isPortal',
      args: [portal],
    });
    if (!registered) {
      await send(client, {
        address: submitter,
        abi: MultiPortalProofSubmitterAbi,
        functionName: 'addPortal',
        args: [portal],
      });
    }
  }
}

/**
 * Deploy the Sky layer at its predicted addresses and read it back. A node that already holds code is left alone,
 * so a re-run after a failed transaction finishes the layer instead of starting it again.
 */
export async function deploySkyLayer(
  client: ExtendedViemWalletClient,
  inputs: SkyLayerInputs,
): Promise<SkyLayerSnapshot> {
  const prediction = predictSkyLayer(inputs);
  if (!(await hasCode(client, CREATE2_DEPLOYER))) {
    throw new Error(`the deterministic deployer ${CREATE2_DEPLOYER} holds no code on this chain.`);
  }
  const environment = await readSkyLayerEnvironment(client, prediction);
  for (const node of prediction.nodes) {
    const address = prediction.addresses[node]!;
    if (await hasCode(client, address)) {
      continue;
    }
    const hash = await client.sendTransaction({
      to: CREATE2_DEPLOYER,
      data: concatHex([prediction.salts[node]!, prediction.initcodes[node]!]),
    } as never);
    await client.waitForTransactionReceipt({ hash });
    if (!(await hasCode(client, address))) {
      throw new Error(`${node} holds no code at ${address} after its deployment.`);
    }
  }
  await grantMockMinters(client, prediction);
  await registerSubmitterPortals(client, prediction);
  await verifySkyLayer(client, prediction);
  return {
    prediction,
    codeHashes: await readSkyLayerCodeHashes(client, prediction),
    environment,
  };
}

/** What this command cannot do for the layer it deploys. One line each, printed beside the addresses. */
export function skyLayerNotes(p: SkyLayerPrediction): string[] {
  const a = p.addresses;
  const notes: string[] = [];
  if (a.daiUsds) {
    notes.push(
      `Grant the mock converter ${a.daiUsds} minter rights on the token ${p.inputs.dai}. The converter mints DAI ` +
        'when a withdrawal of zk-sUSDS converts, and the owner of that token is not this command.',
    );
  }
  if (a.usds) {
    notes.push(
      `\`sky deploy\` grants the mock converter ${a.daiUsds} and MockSUsds ${a.sUsds} minter rights on the test ` +
        `USDS ${a.usds} only when the signer is the owner ${p.inputs.owner}. Otherwise the owner grants them.`,
    );
  }
  notes.push(
    `\`sky deploy\` adds the DAI portal ${p.inputs.daiPortal} and the sUSDS portal ${a.sUsdsPortal} to the ` +
      `MultiPortalProofSubmitter ${a.multiPortalProofSubmitter} only when the signer is its owner ${p.inputs.owner}. ` +
      'Otherwise the owner calls `addPortal` for each.',
    `Give the app the SkyEscrowFactory address ${a.skyEscrowFactory} in its own configuration. It is not a tuple ` +
      'node and not in the manifest.',
  );
  return notes;
}
