import { DEPOSIT_SWEEP_FEE, METADATA_UPDATE_SWEEP_FEE, REGISTRATION_SWEEP_FEE, SipaIntent } from '@oxide/l1-contracts';
import {
  DepositSIPAAbi,
  DepositSIPABytecode,
  DepositSubsidyAbi,
  DepositSubsidyBytecode,
  FPCFunderDAIAbi,
  FPCFunderDAIBytecode,
  FPCFunderTestnetAbi,
  FPCFunderTestnetBytecode,
  FirstProverProofSubmitterAbi,
  FirstProverProofSubmitterBytecode,
  FrozenDepositRefundVerifierAbi,
  FrozenDepositRefundVerifierBytecode,
  FrozenDepositRefundVerifierLinkReferences,
  FrozenDepositRelationsLibAbi,
  FrozenDepositRelationsLibBytecode,
  FrozenNotesRefundVerifierAbi,
  FrozenNotesRefundVerifierBytecode,
  FrozenNotesRefundVerifierLinkReferences,
  FrozenNotesRelationsLibAbi,
  FrozenNotesRelationsLibBytecode,
  OperationExecutorAbi,
  OperationExecutorBytecode,
  OxidePortalAbi,
  OxidePortalBytecode,
  PlainWithdrawalExecutorAbi,
  PlainWithdrawalExecutorBytecode,
  ProverSubsidyAbi,
  ProverSubsidyBytecode,
  RegistrationSIPAAbi,
  RegistrationSIPABytecode,
  SIPAFactoryAbi,
  UnprocessedDepositRefundVerifierAbi,
  UnprocessedDepositRefundVerifierBytecode,
  UnprocessedDepositRefundVerifierLinkReferences,
  UnprocessedDepositRelationsLibAbi,
  UnprocessedDepositRelationsLibBytecode,
  UpdateMetadataSIPAAbi,
  UpdateMetadataSIPABytecode,
  WithdrawalSubsidyAbi,
  WithdrawalSubsidyBytecode,
} from '@oxide/l1-contracts/artifacts.js';
import { linkBytecode } from '@oxide/l1-contracts/deploy/link_bytecode.js';

import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  type PublicClient,
  type WalletClient,
  concatHex,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  stringToHex,
} from 'viem';

/** The canonical deterministic deployment proxy, present on mainnet, Sepolia and every anvil chain. */
export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
/** keccak256 of the proxy's runtime code; a chain whose code at that address differs gets no transaction. */
export const CREATE2_DEPLOYER_CODE_HASH: Hex = '0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989';
const ZERO: Address = '0x0000000000000000000000000000000000000000';

/** Inputs the forge scripts defaulted; a fixture or an operator overrides them through the OXIDE_* variables. */
export const TUPLE_DEFAULTS = {
  rate: (50_000n * 10n ** 18n) / 86_400n,
  globalLimit: 50_000n * 10n ** 18n,
  depositConfig: { approximateMinProfit: 10n ** 17n, max: 12n * 10n ** 18n, minFee: DEPOSIT_SWEEP_FEE },
} as const;

export interface WithdrawalPricing {
  withdrawalSubsidyStartPriceWei: bigint;
  refundSubsidyStartPriceWei: bigint;
  maxSubsidyPerWithdrawal: bigint;
  maxSubsidyPerRefund: bigint;
  subsidyPerProverClaim: bigint;
}

/** Every input the version layer's contracts and bindings depend on, checked before prediction or apply. */
export interface TupleInputs {
  deploymentEnv: string;
  version: string;
  chainId: string;
  owner: Address;
  postDeployOwner?: Address;
  token: Address;
  certManager: Address;
  nitroValidator: Address;
  priceFeed: Address;
  registry: Address;
  rollup: Address;
  rollupVersion: bigint;
  nameRegistry: Address;
  sipaFactory: Address;
  fpcBeneficiary: Hex;
  fpcFundingCut: bigint;
  rate: bigint;
  globalLimit: bigint;
  depositConfig: { approximateMinProfit: bigint; max: bigint; minFee: bigint };
  pricing: WithdrawalPricing;
}

/** `IExecutor.Flow` as the ABI orders it; the withdrawal subsidy prices each flow separately. */
export const EXECUTOR_FLOW = ['Withdrawal', 'FrozenNotesRefund', 'FrozenDepositRefund', 'UnprocessedDepositRefund'];

/** The pricing each flow is configured with: the withdrawal flow, then the three refund flows. */
export function flowPricing(p: WithdrawalPricing): Array<[number, { startPriceWei: bigint; maxSubsidy: bigint }]> {
  const withdrawal = { startPriceWei: p.withdrawalSubsidyStartPriceWei, maxSubsidy: p.maxSubsidyPerWithdrawal };
  const refund = { startPriceWei: p.refundSubsidyStartPriceWei, maxSubsidy: p.maxSubsidyPerRefund };
  return [
    [0, withdrawal],
    [1, refund],
    [2, refund],
    [3, refund],
  ];
}

export const TUPLE_NODES = [
  'frozenNotesRelationsLib',
  'frozenDepositRelationsLib',
  'unprocessedDepositRelationsLib',
  'frozenNotes',
  'frozenDeposit',
  'unprocessedDeposit',
  'operationExecutor',
  'fpcFunder',
  'portal',
  'plainWithdrawalExecutor',
  'depositSIPAImplementation',
  'registrationSIPAImplementation',
  'updateMetadataSIPAImplementation',
  'firstProverProofSubmitter',
  'depositSubsidy',
  'withdrawalSubsidy',
  'proverSubsidy',
] as const;
export type TupleNode = (typeof TUPLE_NODES)[number];
export type TupleAddresses = Record<TupleNode, Address>;

/**
 * Nodes whose identity is the deployment env's: equal code and inputs give one contract shared by every version. The
 * funder is shared state, not stateless: its balances, bounty timer and funding limit carry across the versions.
 */
export const ENV_SCOPED: ReadonlySet<TupleNode> = new Set<TupleNode>([
  'frozenNotesRelationsLib',
  'frozenDepositRelationsLib',
  'unprocessedDepositRelationsLib',
  'frozenNotes',
  'frozenDeposit',
  'unprocessedDeposit',
  'operationExecutor',
  'fpcFunder',
]);

export function tupleSalt(i: Pick<TupleInputs, 'deploymentEnv' | 'version'>, node: TupleNode): Hex {
  const scope = ENV_SCOPED.has(node) ? i.deploymentEnv : `${i.deploymentEnv}/${i.version}`;
  return keccak256(stringToHex(`${scope}/${node}`));
}

function deployData(abi: Abi, bytecode: Hex, args: readonly unknown[]): Hex {
  return encodeDeployData({ abi, bytecode, args } as never);
}

function verifierInitcode(bytecode: Hex, references: unknown, lib: Address, abi: Abi): Hex {
  return deployData(abi, linkBytecode(bytecode, references as never, { RelationsLib: lib }), []);
}

/** The creation code of one node, given the predicted addresses of the nodes before it. */
export function tupleInitcode(node: TupleNode, i: TupleInputs, a: Partial<TupleAddresses>): Hex {
  const need = (n: TupleNode): Address => {
    const address = a[n];
    if (!address) {
      throw new Error(`${node} needs ${n}, which is not predicted yet.`);
    }
    return address;
  };
  switch (node) {
    case 'frozenNotesRelationsLib':
      return deployData(FrozenNotesRelationsLibAbi as Abi, FrozenNotesRelationsLibBytecode, []);
    case 'frozenDepositRelationsLib':
      return deployData(FrozenDepositRelationsLibAbi as Abi, FrozenDepositRelationsLibBytecode, []);
    case 'unprocessedDepositRelationsLib':
      return deployData(UnprocessedDepositRelationsLibAbi as Abi, UnprocessedDepositRelationsLibBytecode, []);
    case 'frozenNotes':
      return verifierInitcode(
        FrozenNotesRefundVerifierBytecode,
        FrozenNotesRefundVerifierLinkReferences,
        need('frozenNotesRelationsLib'),
        FrozenNotesRefundVerifierAbi as Abi,
      );
    case 'frozenDeposit':
      return verifierInitcode(
        FrozenDepositRefundVerifierBytecode,
        FrozenDepositRefundVerifierLinkReferences,
        need('frozenDepositRelationsLib'),
        FrozenDepositRefundVerifierAbi as Abi,
      );
    case 'unprocessedDeposit':
      return verifierInitcode(
        UnprocessedDepositRefundVerifierBytecode,
        UnprocessedDepositRefundVerifierLinkReferences,
        need('unprocessedDepositRelationsLib'),
        UnprocessedDepositRefundVerifierAbi as Abi,
      );
    case 'operationExecutor':
      return deployData(OperationExecutorAbi as Abi, OperationExecutorBytecode, []);
    case 'fpcFunder':
      return i.chainId === '1'
        ? deployData(FPCFunderDAIAbi as Abi, FPCFunderDAIBytecode, [
            i.registry,
            i.rollupVersion,
            i.fpcBeneficiary,
            i.priceFeed,
          ])
        : deployData(FPCFunderTestnetAbi as Abi, FPCFunderTestnetBytecode, [
            i.registry,
            i.rollupVersion,
            i.fpcBeneficiary,
            i.token,
          ]);
    case 'depositSIPAImplementation':
      return deployData(DepositSIPAAbi as Abi, DepositSIPABytecode, [need('portal'), DEPOSIT_SWEEP_FEE]);
    case 'registrationSIPAImplementation':
      return deployData(RegistrationSIPAAbi as Abi, RegistrationSIPABytecode, [
        need('portal'),
        i.nameRegistry,
        REGISTRATION_SWEEP_FEE,
      ]);
    case 'updateMetadataSIPAImplementation':
      return deployData(UpdateMetadataSIPAAbi as Abi, UpdateMetadataSIPABytecode, [
        need('portal'),
        i.nameRegistry,
        METADATA_UPDATE_SWEEP_FEE,
      ]);
    case 'firstProverProofSubmitter':
      return deployData(FirstProverProofSubmitterAbi as Abi, FirstProverProofSubmitterBytecode, [
        i.rollup,
        need('portal'),
      ]);
    case 'portal':
      return deployData(OxidePortalAbi as Abi, OxidePortalBytecode, [
        i.owner,
        { funder: need('fpcFunder'), cut: i.fpcFundingCut },
        i.certManager,
        i.nitroValidator,
        i.token,
        i.registry,
        i.rollupVersion,
        {
          frozenNotes: need('frozenNotes'),
          frozenDeposit: need('frozenDeposit'),
          unprocessedDeposit: need('unprocessedDeposit'),
        },
        i.rate,
        i.globalLimit,
      ]);
    case 'plainWithdrawalExecutor':
      return deployData(PlainWithdrawalExecutorAbi as Abi, PlainWithdrawalExecutorBytecode, [need('portal')]);
    case 'depositSubsidy':
      return deployData(DepositSubsidyAbi as Abi, DepositSubsidyBytecode, [
        i.owner,
        need('portal'),
        i.priceFeed,
        i.sipaFactory,
      ]);
    case 'withdrawalSubsidy':
      return deployData(WithdrawalSubsidyAbi as Abi, WithdrawalSubsidyBytecode, [
        i.owner,
        need('portal'),
        need('plainWithdrawalExecutor'),
        i.priceFeed,
      ]);
    case 'proverSubsidy':
      return deployData(ProverSubsidyAbi as Abi, ProverSubsidyBytecode, [i.owner, need('portal')]);
  }
}

export function create2Address(salt: Hex, initcode: Hex): Address {
  return getContractAddress({ opcode: 'CREATE2', from: CREATE2_DEPLOYER, salt, bytecode: initcode });
}

export interface PredictedTuple {
  addresses: TupleAddresses;
  salts: Record<TupleNode, Hex>;
  initcodes: Record<TupleNode, Hex>;
  /** Nodes taken from the record rather than predicted. */
  given: TupleNode[];
}

const VERIFIER_OF: Partial<Record<TupleNode, TupleNode>> = {
  frozenNotesRelationsLib: 'frozenNotes',
  frozenDepositRelationsLib: 'frozenDeposit',
  unprocessedDepositRelationsLib: 'unprocessedDeposit',
};

/**
 * Every address the tuple will have. A node in `existing` is an input, not a prediction: a version recorded before
 * deterministic addresses keeps its contracts, and only the nodes it lacks are predicted from them. A library whose
 * verifier exists is not needed and is left out. Pure: no chain read.
 */
export function predictTuple(i: TupleInputs, existing: Partial<TupleAddresses> = {}): PredictedTuple {
  const addresses: Partial<TupleAddresses> = {};
  const salts: Partial<Record<TupleNode, Hex>> = {};
  const initcodes: Partial<Record<TupleNode, Hex>> = {};
  const given: TupleNode[] = [];
  for (const node of TUPLE_NODES) {
    const verifier = VERIFIER_OF[node];
    if (verifier && existing[verifier]) {
      continue;
    }
    if (existing[node]) {
      addresses[node] = existing[node];
      given.push(node);
      continue;
    }
    const salt = tupleSalt(i, node);
    const initcode = tupleInitcode(node, i, addresses);
    salts[node] = salt;
    initcodes[node] = initcode;
    addresses[node] = create2Address(salt, initcode);
  }
  return {
    addresses: addresses as TupleAddresses,
    salts: salts as Record<TupleNode, Hex>,
    initcodes: initcodes as Record<TupleNode, Hex>,
    given,
  };
}

async function hasCode(client: PublicClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return code !== undefined && code !== '0x';
}

const read = (client: PublicClient, address: Address, abi: Abi, functionName: string, args: unknown[] = []) =>
  client.readContract({ address, abi, functionName, args } as never) as Promise<unknown>;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * True for a revert that carries no data and no reason beyond "execution reverted": the shape of the ABI decoder's
 * refusal of an out-of-range enum argument. A provider failure does not have this shape, and a revert with data or
 * with its own message does not either.
 */
function isEmptyRevert(error: unknown): boolean {
  const revert = error instanceof BaseError ? error.walk(e => e instanceof ContractFunctionRevertedError) : undefined;
  if (!(revert instanceof ContractFunctionRevertedError) || revert.data !== undefined) {
    return false;
  }
  const empty = revert.raw === undefined || revert.raw === '0x';
  return empty && (revert.reason === 'execution reverted' || (revert.raw === '0x' && revert.reason === undefined));
}

/**
 * The metadata implementation the SIPA factory names for a Portal, or `undefined` when the factory cannot decode the
 * metadata intent. `implementationFor` is a mapping getter without a condition of its own, so the only empty revert
 * this view call can raise is the ABI decoder's refusal of an intent the factory's enum does not have: a factory
 * compiled before the metadata intent. Every other error propagates: an RPC failure is not an old factory.
 */
async function readMetadataBinding(
  client: PublicClient,
  factory: Address,
  portal: Address,
): Promise<Address | undefined> {
  try {
    return (await read(client, factory, SIPAFactoryAbi as Abi, 'implementationFor', [
      portal,
      SipaIntent.UpdateMetadata,
    ])) as Address;
  } catch (error) {
    if (isEmptyRevert(error)) {
      return undefined;
    }
    throw error;
  }
}

/** One binding the tuple needs: its read decides whether the write runs; `blocked` names a state no write repairs. */
export interface BindingStatus {
  name: string;
  done: boolean;
  observed: string | string[] | null;
  blocked?: string;
}

/** The bindings' current state, read from the chain; nodes without code report their bindings as not done. */
export async function readBindings(client: PublicClient, i: TupleInputs, a: TupleAddresses): Promise<BindingStatus[]> {
  const out: BindingStatus[] = [];
  const codes = Object.fromEntries(
    await Promise.all(
      (
        [
          'depositSIPAImplementation',
          'registrationSIPAImplementation',
          'updateMetadataSIPAImplementation',
          'portal',
          'depositSubsidy',
          'withdrawalSubsidy',
          'proverSubsidy',
        ] as const
      ).map(async n => [n, await hasCode(client, a[n])] as const),
    ),
  ) as Record<string, boolean>;
  const factoryExists = await hasCode(client, i.sipaFactory);
  const factoryOwner = factoryExists
    ? ((await read(client, i.sipaFactory, SIPAFactoryAbi as Abi, 'owner')) as Address)
    : undefined;
  // Read before the Portal exists: the factory's enum decoder, not the Portal, decides whether a third binding can be.
  const metadataBinding: Address | undefined = factoryExists
    ? await readMetadataBinding(client, i.sipaFactory, a.portal)
    : ZERO;
  for (const [impl, intent] of [
    ['depositSIPAImplementation', SipaIntent.Deposit],
    ['registrationSIPAImplementation', SipaIntent.Registration],
    ['updateMetadataSIPAImplementation', SipaIntent.UpdateMetadata],
  ] as const) {
    const blessed =
      intent === SipaIntent.UpdateMetadata
        ? (metadataBinding ?? ZERO)
        : codes.portal && factoryExists
          ? ((await read(client, i.sipaFactory, SIPAFactoryAbi as Abi, 'implementationFor', [
              a.portal,
              intent,
            ])) as Address)
          : ZERO;
    const status: BindingStatus = {
      name: `bless ${impl}`,
      done: same(blessed, a[impl]),
      observed: blessed.toLowerCase(),
    };
    if (intent === SipaIntent.UpdateMetadata && metadataBinding === undefined) {
      status.blocked =
        `SIPAFactory ${i.sipaFactory} decodes two intents and cannot bind a metadata implementation; ` +
        'a compatible environment contract generation is required.';
    }
    if (!status.done && !same(blessed, ZERO)) {
      status.blocked = `SIPAFactory already names ${blessed} for the Portal's ${impl}.`;
    }
    if (!status.done && !status.blocked && (!factoryOwner || !same(factoryOwner, i.owner))) {
      status.blocked = factoryOwner
        ? `The SIPA factory is owned by ${factoryOwner}; the configured signer cannot bless an implementation.`
        : 'The SIPA factory holds no code.';
    }
    out.push(status);
  }
  if (codes.depositSubsidy) {
    const [minProfit, max, minFee] = (await read(
      client,
      a.depositSubsidy,
      DepositSubsidyAbi as Abi,
      '$depositConfig',
    )) as [bigint, bigint, bigint];
    const c = i.depositConfig;
    out.push({
      name: 'depositSubsidy.setDepositConfig',
      done: minProfit === c.approximateMinProfit && max === c.max && minFee === c.minFee,
      observed: [minProfit, max, minFee].map(String),
    });
  } else {
    out.push({ name: 'depositSubsidy.setDepositConfig', done: false, observed: null });
  }
  for (const [flow, wanted] of flowPricing(i.pricing)) {
    const name = `withdrawalSubsidy.setFlowPricing(${EXECUTOR_FLOW[flow]})`;
    if (!codes.withdrawalSubsidy) {
      out.push({ name, done: false, observed: null });
      continue;
    }
    const [startPriceWei, maxSubsidy] = (await read(
      client,
      a.withdrawalSubsidy,
      WithdrawalSubsidyAbi as Abi,
      '$flowPricing',
      [flow],
    )) as [bigint, bigint];
    out.push({
      name,
      done: startPriceWei === wanted.startPriceWei && maxSubsidy === wanted.maxSubsidy,
      observed: [`startPriceWei=${startPriceWei}`, `maxSubsidy=${maxSubsidy}`],
    });
  }
  if (codes.proverSubsidy) {
    const perClaim = (await read(client, a.proverSubsidy, ProverSubsidyAbi as Abi, '$subsidyPerProverClaim')) as bigint;
    out.push({
      name: 'proverSubsidy.setSubsidy',
      done: perClaim === i.pricing.subsidyPerProverClaim,
      observed: String(perClaim),
    });
  } else {
    out.push({ name: 'proverSubsidy.setSubsidy', done: false, observed: null });
  }
  for (const subsidy of ['depositSubsidy', 'withdrawalSubsidy', 'proverSubsidy'] as const) {
    const wanted = i.postDeployOwner ?? i.owner;
    const owner = codes[subsidy]
      ? ((await read(client, a[subsidy], DepositSubsidyAbi as Abi, 'owner')) as Address)
      : i.owner;
    const settings = out.filter(b => b.name.startsWith(`${subsidy}.`) && !b.name.includes('.owner'));
    for (const setting of settings) {
      if (codes[subsidy] && !setting.done && !same(owner, i.owner)) {
        setting.blocked = `${subsidy} is owned by ${owner}; the configured signer cannot change its settings.`;
      }
    }
    out.push({
      name: `${subsidy}.owner = ${wanted}`,
      done: codes[subsidy] && same(owner, wanted),
      observed: codes[subsidy] ? owner.toLowerCase() : null,
      ...(codes[subsidy] && !same(owner, wanted) && !same(owner, i.owner)
        ? { blocked: `${subsidy} is owned by ${owner}; the configured signer cannot transfer ownership.` }
        : {}),
    });
  }
  return out;
}

export interface TupleClients {
  publicClient: PublicClient;
  walletClient: WalletClient;
  account: Address;
}

// The wallet client carries the local account, which signs; naming an address here would ask the node to sign.
async function send(c: TupleClients, what: string, tx: Record<string, unknown>): Promise<void> {
  const hash = await c.walletClient.sendTransaction(tx as never);
  const receipt = await c.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`${what} reverted in ${hash}.`);
  }
}

export interface TupleBindingCall {
  name: string;
  address: Address;
  abi: Abi;
  functionName: string;
  args: unknown[];
  dependencies: TupleNode[];
  after: string[];
}

export function tupleBindingCalls(i: TupleInputs, a: TupleAddresses): TupleBindingCall[] {
  const calls: TupleBindingCall[] = [];
  const add = (
    name: string,
    address: Address,
    abi: Abi,
    functionName: string,
    args: unknown[],
    dependencies: TupleNode[],
    after: string[] = [],
  ) => {
    calls.push({ name, address, abi, functionName, args, dependencies, after });
  };
  for (const impl of [
    'depositSIPAImplementation',
    'registrationSIPAImplementation',
    'updateMetadataSIPAImplementation',
  ] as const) {
    add(`bless ${impl}`, i.sipaFactory, SIPAFactoryAbi as Abi, 'bless', [a[impl]], ['portal', impl]);
  }
  add(
    'depositSubsidy.setDepositConfig',
    a.depositSubsidy,
    DepositSubsidyAbi as Abi,
    'setDepositConfig',
    [i.depositConfig.approximateMinProfit, i.depositConfig.max, i.depositConfig.minFee],
    ['depositSubsidy'],
  );
  for (const [flow, pricing] of flowPricing(i.pricing)) {
    add(
      `withdrawalSubsidy.setFlowPricing(${EXECUTOR_FLOW[flow]})`,
      a.withdrawalSubsidy,
      WithdrawalSubsidyAbi as Abi,
      'setFlowPricing',
      [flow, pricing],
      ['withdrawalSubsidy'],
    );
  }
  add(
    'proverSubsidy.setSubsidy',
    a.proverSubsidy,
    ProverSubsidyAbi as Abi,
    'setSubsidy',
    [i.pricing.subsidyPerProverClaim],
    ['proverSubsidy'],
  );
  for (const subsidy of ['depositSubsidy', 'withdrawalSubsidy', 'proverSubsidy'] as const) {
    const wanted = i.postDeployOwner ?? i.owner;
    add(
      `${subsidy}.owner = ${wanted}`,
      a[subsidy],
      DepositSubsidyAbi as Abi,
      'transferOwnership',
      [wanted],
      [subsidy],
      calls.filter(c => c.name.startsWith(`${subsidy}.`)).map(c => c.name),
    );
  }
  return calls;
}

export function bindingCalldata(call: TupleBindingCall): Hex {
  return encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args });
}

export async function applyTupleContract(
  c: TupleClients,
  predicted: PredictedTuple,
  node: TupleNode,
): Promise<boolean> {
  if (await hasCode(c.publicClient, predicted.addresses[node])) {
    return false;
  }
  if (predicted.given.includes(node)) {
    throw new Error(`External ${node} ${predicted.addresses[node]} holds no code.`);
  }
  const code = await c.publicClient.getCode({ address: CREATE2_DEPLOYER });
  if (!code || keccak256(code) !== CREATE2_DEPLOYER_CODE_HASH) {
    throw new Error('The deterministic deployer does not hold the canonical proxy code.');
  }
  await send(c, `deploy ${node}`, {
    to: CREATE2_DEPLOYER,
    data: concatHex([predicted.salts[node], predicted.initcodes[node]]),
  });
  if (!(await hasCode(c.publicClient, predicted.addresses[node]))) {
    throw new Error(`${node} holds no code after deployment.`);
  }
  return true;
}

export async function applyTupleBinding(
  c: TupleClients,
  i: TupleInputs,
  a: TupleAddresses,
  name: string,
): Promise<boolean> {
  const call = tupleBindingCalls(i, a).find(b => b.name === name);
  if (!call) {
    throw new Error(`Unknown tuple binding '${name}'.`);
  }
  const statuses = await readBindings(c.publicClient, i, a);
  const status = statuses.find(b => b.name === name)!;
  if (status.blocked) {
    throw new Error(status.blocked);
  }
  if (status.done) {
    return false;
  }
  for (const prerequisite of call.after) {
    if (!statuses.find(b => b.name === prerequisite)?.done) {
      throw new Error(`${name} requires binding '${prerequisite}'.`);
    }
  }
  for (const node of call.dependencies) {
    if (!(await hasCode(c.publicClient, a[node]))) {
      throw new Error(`${name} requires contract '${node}'.`);
    }
  }
  const hash = await c.walletClient.writeContract({
    address: call.address,
    abi: call.abi,
    functionName: call.functionName,
    args: call.args,
  } as never);
  const receipt = await c.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`${name} reverted in ${hash}.`);
  }
  if (!(await readBindings(c.publicClient, i, a)).find(b => b.name === name)?.done) {
    throw new Error(`${name} did not satisfy its postcondition.`);
  }
  return true;
}

export interface TupleApply {
  predicted: PredictedTuple;
  deployed: TupleNode[];
  bound: string[];
}

/**
 * Deploy every node whose predicted address holds no code, through the deterministic deployer, then run each binding
 * whose read says it is not done. Equal code and inputs are the same contract, so a node with code is reused, across
 * versions for the env-scoped nodes. A binding whose read names a state no write repairs stops the apply.
 */
export async function applyTuple(
  c: TupleClients,
  i: TupleInputs,
  existing: Partial<TupleAddresses> = {},
  log: (line: string) => void = line => console.error(line),
): Promise<TupleApply> {
  if (!same(c.account, i.owner)) {
    throw new Error(`the signer ${c.account} is not the tuple owner ${i.owner}; the bindings need the owner.`);
  }
  const deployerCode = await c.publicClient.getCode({ address: CREATE2_DEPLOYER });
  if (!deployerCode || keccak256(deployerCode) !== CREATE2_DEPLOYER_CODE_HASH) {
    throw new Error(
      `the deterministic deployer ${CREATE2_DEPLOYER} on chain ${i.chainId} does not hold the canonical proxy code.`,
    );
  }
  const predicted = predictTuple(i, existing);
  const a = predicted.addresses;
  // Conflicts are refused before anything is deployed: a factory entry that names another implementation is a
  // state no write repairs, and a new version label is the exit.
  const before = await readBindings(c.publicClient, i, a);
  const conflicts = before.filter(b => b.blocked);
  if (conflicts.length > 0) {
    throw new Error(
      `the tuple cannot be bound: ${conflicts.map(b => `${b.name}: ${b.blocked}`).join(' ')} Nothing was deployed.`,
    );
  }
  const deployed: TupleNode[] = [];
  for (const node of TUPLE_NODES) {
    if (a[node] === undefined) {
      continue;
    }
    log(`  ${node} -> ${a[node]}`);
    if (await applyTupleContract(c, predicted, node)) {
      deployed.push(node);
    }
  }
  const bound: string[] = [];
  for (const call of tupleBindingCalls(i, a)) {
    log(`  ${call.name}`);
    if (await applyTupleBinding(c, i, a, call.name)) {
      bound.push(call.name);
    }
  }

  const after = await readBindings(c.publicClient, i, a);
  const undone = after.filter(b => !b.done);
  if (undone.length > 0) {
    throw new Error(`bindings still not done after apply: ${undone.map(b => b.name).join(', ')}.`);
  }
  return { predicted, deployed, bound };
}

/** The forge `--libraries` entries for the linked verifiers, from the predicted library addresses. */
export function verifierLibraries(a: TupleAddresses): string[] {
  return [
    `src/generated/FrozenNotesRefundVerifier.sol:RelationsLib:${a.frozenNotesRelationsLib}`,
    `src/generated/FrozenDepositRefundVerifier.sol:RelationsLib:${a.frozenDepositRelationsLib}`,
    `src/generated/UnprocessedDepositRefundVerifier.sol:RelationsLib:${a.unprocessedDepositRelationsLib}`,
  ];
}
