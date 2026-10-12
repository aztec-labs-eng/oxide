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
  ForwardingTableAbi,
  ForwardingTableBytecode,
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
  PortalFactoryAbi,
  PortalFactoryBytecode,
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
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  stringToHex,
  zeroHash,
} from 'viem';

/** The canonical deterministic deployment proxy, present on mainnet, Sepolia and every anvil chain. */
export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
/** keccak256 of the proxy's runtime code; a chain whose code at that address differs gets no transaction. */
export const CREATE2_DEPLOYER_CODE_HASH: Hex = '0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989';
const ZERO: Address = '0x0000000000000000000000000000000000000000';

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
  teeRegistry: Address;
  priceFeed: Address;
  registry: Address;
  rollup: Address;
  rollupVersion: bigint;
  nameRegistry: Address;
  sipaFactory: Address;
  fpcBeneficiary: Hex;
  txAmountCap: bigint;
  rate: bigint;
  globalLimit: bigint;
  depositConfig: {
    approximateMinProfit: bigint;
    max: bigint;
    minFee: bigint;
    minCreditedAmount: bigint;
    overheadGas: bigint;
  };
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
  'portalFactory',
  'portal',
  'plainWithdrawalExecutor',
  'depositSIPAImplementation',
  'registrationSIPAImplementation',
  'updateMetadataSIPAImplementation',
  'firstProverProofSubmitter',
  'depositSubsidy',
  'withdrawalSubsidy',
  'proverSubsidy',
  'forwardingTable',
] as const;
export type TupleNode = (typeof TUPLE_NODES)[number];

/**
 * The intents of the label token's row in the forwarding table. The tips are the sweep fees that the SIPA
 * implementations pin, and the beneficiary takes no fee until the fee pool exists.
 */
export const FORWARDING_TABLE_INTENTS = [
  { intent: SipaIntent.Deposit, beneficiaryFee: 0n, sweepTip: DEPOSIT_SWEEP_FEE },
  { intent: SipaIntent.Registration, beneficiaryFee: 0n, sweepTip: REGISTRATION_SWEEP_FEE },
  { intent: SipaIntent.UpdateMetadata, beneficiaryFee: 0n, sweepTip: METADATA_UPDATE_SWEEP_FEE },
];

/** `abi.encode(InitialRow[])` with no rows: the deploy writes the rows with `setRow`, so they do not change the address. */
const NO_INITIAL_ROWS = encodeAbiParameters(
  [
    {
      type: 'tuple[]',
      components: [
        { name: 'token', type: 'address' },
        { name: 'portal', type: 'address' },
        {
          name: 'intents',
          type: 'tuple[]',
          components: [
            { name: 'intent', type: 'uint8' },
            { name: 'beneficiaryFee', type: 'uint128' },
            { name: 'sweepTip', type: 'uint128' },
          ],
        },
      ],
    },
  ],
  [[]],
);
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
      return deployData(FirstProverProofSubmitterAbi as Abi, FirstProverProofSubmitterBytecode, [i.rollup]);
    case 'portalFactory':
      return deployData(PortalFactoryAbi as Abi, PortalFactoryBytecode, [
        i.owner,
        i.teeRegistry,
        i.registry,
        i.rollupVersion,
        {
          frozenNotes: need('frozenNotes'),
          frozenDeposit: need('frozenDeposit'),
          unprocessedDeposit: need('unprocessedDeposit'),
        },
      ]);
    case 'portal':
      return deployData(OxidePortalAbi as Abi, OxidePortalBytecode, [
        i.teeRegistry,
        i.token,
        i.registry,
        i.rollupVersion,
        {
          frozenNotes: need('frozenNotes'),
          frozenDeposit: need('frozenDeposit'),
          unprocessedDeposit: need('unprocessedDeposit'),
        },
        i.txAmountCap,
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
    case 'forwardingTable':
      return deployData(ForwardingTableAbi as Abi, ForwardingTableBytecode, [
        i.owner,
        i.rollupVersion,
        need('fpcFunder'),
        NO_INITIAL_ROWS,
      ]);
  }
}

export function create2Address(salt: Hex, initcode: Hex, from: Address = CREATE2_DEPLOYER): Address {
  return getContractAddress({ opcode: 'CREATE2', from, salt, bytecode: initcode });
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

/** `PortalFactory` deploys every portal with this salt, so its address follows from the factory and the initcode. */
const PORTAL_SALT: Hex = zeroHash;

/**
 * Every address the tuple will have. A node in `existing` is an input, not a prediction: a version recorded before
 * deterministic addresses keeps its contracts, and only the nodes it lacks are predicted from them. A library whose
 * verifier exists, and the factory of an existing portal, are not needed and are left out. Pure: no chain read.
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
    if (node === 'portalFactory' && existing.portal) {
      continue;
    }
    const salt = node === 'portal' ? PORTAL_SALT : tupleSalt(i, node);
    const initcode = tupleInitcode(node, i, addresses);
    salts[node] = salt;
    initcodes[node] = initcode;
    const from = node === 'portal' ? addresses.portalFactory : CREATE2_DEPLOYER;
    if (!from) {
      throw new Error('The portal address needs the portalFactory address.');
    }
    addresses[node] = create2Address(salt, initcode, from);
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
          'forwardingTable',
        ] as const
      ).map(async n => [n, await hasCode(client, a[n])] as const),
    ),
  ) as Record<string, boolean>;
  const factoryExists = await hasCode(client, i.sipaFactory);
  const factoryOwner = factoryExists
    ? ((await read(client, i.sipaFactory, SIPAFactoryAbi as Abi, 'owner')) as Address)
    : undefined;
  for (const [impl, intent] of [
    ['depositSIPAImplementation', SipaIntent.Deposit],
    ['registrationSIPAImplementation', SipaIntent.Registration],
    ['updateMetadataSIPAImplementation', SipaIntent.UpdateMetadata],
  ] as const) {
    const blessed =
      codes.portal && factoryExists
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
    const [minProfit, max, minFee, minCreditedAmount, overheadGas] = (await read(
      client,
      a.depositSubsidy,
      DepositSubsidyAbi as Abi,
      '$depositConfig',
    )) as [bigint, bigint, bigint, bigint, bigint];
    const c = i.depositConfig;
    out.push({
      name: 'depositSubsidy.setDepositConfig',
      done:
        minProfit === c.approximateMinProfit &&
        max === c.max &&
        minFee === c.minFee &&
        minCreditedAmount === c.minCreditedAmount &&
        overheadGas === c.overheadGas,
      observed: [minProfit, max, minFee, minCreditedAmount, overheadGas].map(String),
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
  if (codes.forwardingTable) {
    const observed = await readForwardingTableRow(client, a.forwardingTable, i.token);
    out.push({
      name: 'forwardingTable.setRow',
      done: observed.join() === forwardingTableRowState(a.portal, FORWARDING_TABLE_INTENTS).join(),
      observed,
    });
  } else {
    out.push({ name: 'forwardingTable.setRow', done: false, observed: null });
  }
  for (const owned of OWNED_NODES) {
    const wanted = i.postDeployOwner ?? i.owner;
    const owner = codes[owned]
      ? ((await read(client, a[owned], DepositSubsidyAbi as Abi, 'owner')) as Address)
      : i.owner;
    const settings = out.filter(b => b.name.startsWith(`${owned}.`) && !b.name.includes('.owner'));
    for (const setting of settings) {
      if (codes[owned] && !setting.done && !same(owner, i.owner)) {
        setting.blocked = `${owned} is owned by ${owner}; the configured signer cannot change its settings.`;
      }
    }
    out.push({
      name: `${owned}.owner = ${wanted}`,
      done: codes[owned] && same(owner, wanted),
      observed: codes[owned] ? owner.toLowerCase() : null,
      ...(codes[owned] && !same(owner, wanted) && !same(owner, i.owner)
        ? { blocked: `${owned} is owned by ${owner}; the configured signer cannot transfer ownership.` }
        : {}),
    });
  }
  return out;
}

/** The nodes that the deploy configures as their first owner, then hands to `postDeployOwner`. */
const OWNED_NODES = ['depositSubsidy', 'withdrawalSubsidy', 'proverSubsidy', 'forwardingTable'] as const;

const ROW_INTENTS = [SipaIntent.Deposit, SipaIntent.Registration, SipaIntent.UpdateMetadata];

/** A row as the bindings compare it: the portal, then `beneficiaryFee/sweepTip` or `none` for each intent. */
export function forwardingTableRowState(
  portal: Address,
  intents: { intent: SipaIntent; beneficiaryFee: bigint; sweepTip: bigint }[],
): string[] {
  return [
    `portal=${portal.toLowerCase()}`,
    ...ROW_INTENTS.map(intent => {
      const entry = intents.find(e => e.intent === intent);
      return `${SipaIntent[intent]}=${entry ? `${entry.beneficiaryFee}/${entry.sweepTip}` : 'none'}`;
    }),
  ];
}

async function readForwardingTableRow(client: PublicClient, table: Address, token: Address): Promise<string[]> {
  const portal = (await read(client, table, ForwardingTableAbi as Abi, '$rows', [token])) as Address;
  const intents = [];
  if (!same(portal, ZERO)) {
    for (const intent of ROW_INTENTS) {
      try {
        const [, , beneficiaryFee, sweepTip] = (await read(client, table, ForwardingTableAbi as Abi, 'rowFor', [
          token,
          intent,
        ])) as [Address, Address, bigint, bigint];
        intents.push({ intent, beneficiaryFee, sweepTip });
      } catch (err) {
        if (!(err instanceof BaseError && err.walk(e => e instanceof ContractFunctionRevertedError))) {
          throw err;
        }
      }
    }
  }
  return forwardingTableRowState(portal, intents);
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
    [
      i.depositConfig.approximateMinProfit,
      i.depositConfig.max,
      i.depositConfig.minFee,
      i.depositConfig.minCreditedAmount,
      i.depositConfig.overheadGas,
    ],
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
  add(
    'forwardingTable.setRow',
    a.forwardingTable,
    ForwardingTableAbi as Abi,
    'setRow',
    [i.token, a.portal, FORWARDING_TABLE_INTENTS],
    ['forwardingTable', 'portal'],
  );
  for (const owned of OWNED_NODES) {
    const wanted = i.postDeployOwner ?? i.owner;
    add(
      `${owned}.owner = ${wanted}`,
      a[owned],
      DepositSubsidyAbi as Abi,
      'transferOwnership',
      [wanted],
      [owned],
      calls.filter(c => c.name.startsWith(`${owned}.`)).map(c => c.name),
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
  if (predicted.given.includes(node) && !(await hasCode(c.publicClient, predicted.addresses[node]))) {
    throw new Error(`External ${node} ${predicted.addresses[node]} holds no code.`);
  }
  return await applyCreate2Contract(c, {
    name: node,
    address: predicted.addresses[node],
    salt: predicted.salts[node],
    initcode: predicted.initcodes[node],
  });
}

export async function applyCreate2Contract(
  c: TupleClients,
  contract: { name: string; address: Address; salt: Hex; initcode: Hex },
): Promise<boolean> {
  const { name, address, salt, initcode } = contract;
  if (await hasCode(c.publicClient, address)) {
    return false;
  }
  const code = await c.publicClient.getCode({ address: CREATE2_DEPLOYER });
  if (!code || keccak256(code) !== CREATE2_DEPLOYER_CODE_HASH) {
    throw new Error('The deterministic deployer does not hold the canonical proxy code.');
  }
  await send(c, `deploy ${name}`, { to: CREATE2_DEPLOYER, data: concatHex([salt, initcode]) });
  if (!(await hasCode(c.publicClient, address))) {
    throw new Error(`${name} holds no code after deployment.`);
  }
  return true;
}

/** Deploys the portal through the factory with `l2Token`. A portal that already holds code needs no transaction. */
export async function applyPortal(c: TupleClients, i: TupleInputs, l2Token: Hex, a: TupleAddresses): Promise<boolean> {
  if (await hasCode(c.publicClient, a.portal)) {
    return false;
  }
  const mismatch = await factoryPortalMismatch(c.publicClient, i, a);
  if (mismatch) {
    throw new Error(mismatch);
  }
  const data = encodeFunctionData({
    abi: PortalFactoryAbi,
    functionName: 'deployPortal',
    args: [i.token, l2Token, portalCaps(i)],
  });
  await send(c, 'deploy portal', { to: a.portalFactory, data });
  if (!(await hasCode(c.publicClient, a.portal))) {
    throw new Error('portal holds no code after deployment.');
  }
  return true;
}

/** Compares the portal address that the deployed factory gives with ours. Returns the mismatch message, if any. */
export async function factoryPortalMismatch(
  client: PublicClient,
  i: TupleInputs,
  a: TupleAddresses,
): Promise<string | undefined> {
  const actual = (await read(client, a.portalFactory, PortalFactoryAbi as Abi, 'predictPortalAddress', [
    i.token,
    portalCaps(i),
  ])) as Address;
  return same(actual, a.portal)
    ? undefined
    : `The portal factory deploys the portal at ${actual}, not at the predicted ${a.portal}.`;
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

function portalCaps(i: TupleInputs) {
  return { txAmountCap: i.txAmountCap, rate: i.rate, globalLimit: i.globalLimit };
}
