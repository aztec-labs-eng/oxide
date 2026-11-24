import { TestERC20Abi } from '@aztec-foundation/l1-artifacts/TestERC20Abi';
import { TestERC20Bytecode } from '@aztec-foundation/l1-artifacts/TestERC20Bytecode';
import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { ExtendedViemWalletClient } from '@aztec-labs/ethereum/types';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  ADD_PASSKEY_SWEEP_FEE,
  AccountMetadataRegistryAbi,
  DepositSubsidyAbi,
  type ForwardingTableFactoryFees,
  MockVerifierAbi,
  MockVerifierBytecode,
  type SIPAFactories,
  addForwardingTableFactories,
  buildSipaDeployAndSweepOperation,
  defaultForwardingTableFees,
  defaultSweepGasCeilings,
  deployAddPasskeySIPAFactory,
  deployDepositSubsidy,
  deployNameRegistryStack,
  deployOperationExecutor,
  deployOxideAccountFactory,
  deployPortalFactory,
  deployRegistrationController,
  encodeDepositIntentData,
  predictSIPA,
  readSIPAImplementation,
  readSIPAImplementations,
  setRegistrationFactory,
  setSweepGasCeiling,
} from '@oxide/l1-contracts';
import { type BroadcastL1Operation, L1OperationCondition } from '@oxide/oxide-lib/l1_operation_calldata.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';

import { expect } from '@jest/globals';
import {
  type Address,
  type GetContractReturnType,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  getContract,
  http,
  keccak256,
} from 'viem';

import { deployCanonicalEntryPoint } from '../l1/entry_point.js';
import { deploy, waitForL1 } from '../l1/l1.js';
import { TX_AMOUNT_CAP } from '../portal/portal_factory.js';
import { deployLocalTeeRegistry } from '../tee/deploy_local_tee_registry.js';
import { addTestForwardingTableRows, deployTestForwardingTable } from './forwarding_table.js';

const MAX_UINT256 = (1n << 256n) - 1n;
const RESOLVER_URL = 'http://resolver.local.invalid';
// The registry only accepts on-curve public keys. These suites never resolve a name, so the operator entry just
// needs some valid point: the secp256k1 generator.
const SECP256K1_G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

export interface DeployedDepositL1 {
  token: Address;
  verifier: Address;
  nameRegistry: Address;
  accountMetadataRegistry: Address;
  /** The account factory whose accounts the registration factory registers. */
  accountFactory: Address;
  /** The NamePortal that the registration factory notifies L2 through. */
  namePortal: Address;
  depositSIPAFactory: Address;
  registrationSIPAFactory: Address;
  depositSIPAImplementation: Address;
  registrationSIPAImplementation: Address;
  sipaResolver: Address;
  portal: Address;
  /** The table that the factories pin. It lists `token` at `portal` for the deposit and the registration factory. */
  forwardingTable: Address;
  resolverOperator: Address;
  depositSubsidy: Address;
  operationExecutor: Address;
}

/** The arguments of `DepositSubsidy.setDepositConfig`, in token units. */
export interface DepositSubsidyConfig {
  targetRelayerProfit: bigint;
  maxSubsidyPerOperation: bigint;
  minCreditedAmount: bigint;
}

/** Sets the config of the deposit subsidy at `depositSubsidy`, as its owner, and checks that it reads back. */
export async function setDepositSubsidyConfig(
  l1Client: ExtendedViemWalletClient,
  depositSubsidy: Address,
  config: DepositSubsidyConfig,
): Promise<void> {
  const subsidy = getContract({ address: depositSubsidy, abi: DepositSubsidyAbi, client: l1Client });
  await waitForL1(
    l1Client,
    await subsidy.write.setDepositConfig([
      config.targetRelayerProfit,
      config.maxSubsidyPerOperation,
      config.minCreditedAmount,
    ]),
  );
  expect(await subsidy.read.$depositConfig()).toEqual([
    config.targetRelayerProfit,
    config.maxSubsidyPerOperation,
    config.minCreditedAmount,
  ]);
}

export function depositToken(
  l1Client: ExtendedViemWalletClient,
  address: Address,
): GetContractReturnType<typeof TestERC20Abi, ExtendedViemWalletClient> {
  return getContract({ address, abi: TestERC20Abi, client: l1Client });
}

/**
 * Deploys a portal with its deposit path: a token minted to the deployer, a forwarding table, the name registry stack
 * with the deposit and the registration SIPA factories on that table, a configured and funded deposit subsidy that
 * lists both factories, a resolver operator entry, and an operation executor.
 */
export async function deployDepositL1(
  l1Client: ExtendedViemWalletClient,
  args: {
    l1RpcUrl: string;
    broadcaster: Fr;
    /** The suite's ETH/USD feed, so the deposit subsidy's math and the relayer's profit check agree. */
    priceFeed: EthAddress;
    aztec: {
      registry: Address;
      rollupVersion: bigint;
    };
    /** What the deployer is minted. */
    mintAmount: bigint;
    subsidy: DepositSubsidyConfig;
    subsidyBudget: bigint;
    /** The fees of each SIPA factory in the forwarding table. Without it, the table has the default fees. */
    forwardingTableFees?: (
      factories: Pick<SIPAFactories, 'depositSIPAFactory' | 'registrationSIPAFactory'>,
    ) => ForwardingTableFactoryFees[];
  },
): Promise<DeployedDepositL1> {
  if (!l1Client.chain) {
    throw new Error('L1 client does not expose a chain');
  }
  const publicClient = createPublicClient({
    chain: l1Client.chain,
    transport: http(args.l1RpcUrl),
    ccipRead: false,
  });
  const token = await deploy(l1Client, TestERC20Abi, TestERC20Bytecode, [
    'Oxide E2E USD',
    'oUSD',
    l1Client.account.address,
  ]);
  const tokenContract = getContract({ address: token, abi: TestERC20Abi, client: l1Client });
  await waitForL1(l1Client, await tokenContract.write.mint([l1Client.account.address, args.mintAmount]));

  const verifier = await deploy(l1Client, MockVerifierAbi, MockVerifierBytecode);
  // The factories pin the table, so it comes first. Its rows key the fees by factory, so they come after.
  const forwardingTable = await deployTestForwardingTable(l1Client, publicClient, args.aztec.rollupVersion);
  // A suite that sweeps registrations or passkey additions adds a RegistrationController with `deployIdentityL1`.
  const accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
  const {
    nameRegistry,
    namePortal,
    accountMetadataRegistry,
    depositSIPAFactory,
    registrationSIPAFactory,
    sipaResolver,
  } = await deployNameRegistryStack(l1Client, publicClient, {
    verifier,
    domainOwner: l1Client.account.address,
    forwardingTable,
    accountFactory,
    aztecRegistry: args.aztec.registry,
  });
  const owner = EthAddress.fromString(l1Client.account.address);
  const teeRegistry = await deployLocalTeeRegistry(l1Client, {
    registry: EthAddress.fromString(args.aztec.registry),
    rollupVersion: args.aztec.rollupVersion,
  });
  const factory = await deployPortalFactory(l1Client, {
    owner,
    teeRegistry: teeRegistry.address,
    registry: EthAddress.fromString(args.aztec.registry),
    rollupVersion: args.aztec.rollupVersion,
    verifiers: {
      frozenNotes: EthAddress.fromString(verifier),
      frozenDeposits: EthAddress.fromString(verifier),
      unprocessedDeposit: EthAddress.fromString(verifier),
    },
  });
  const { portal } = await factory.deployPortal(
    {
      underlying: EthAddress.fromString(token),
      txAmountCap: TX_AMOUNT_CAP,
      rate: 0n,
      globalLimit: MAX_UINT256,
    },
    AztecAddress.fromFieldUnsafe(args.broadcaster),
    { waitForReceipt: true },
  );

  const portalAddress = portal.address.toString() as Address;
  // A SIPA reaches the portal through its factory's forwarding table, so the table must list the token for the
  // SIPA's factory.
  const factories = { depositSIPAFactory, registrationSIPAFactory };
  await addTestForwardingTableRows(l1Client, publicClient, forwardingTable, {
    rows: [{ token, portal: portalAddress }],
    fees: args.forwardingTableFees?.(factories) ?? defaultForwardingTableFees(factories),
  });
  const { depositSIPAImplementation, registrationSIPAImplementation } = await readSIPAImplementations(
    publicClient,
    factories,
  );
  const operationExecutor = (await deployOperationExecutor(l1Client)).toString() as Address;
  const depositSubsidy = (
    await deployDepositSubsidy(
      l1Client,
      owner,
      EthAddress.fromString(portalAddress),
      EthAddress.fromString(operationExecutor),
      args.priceFeed,
      defaultSweepGasCeilings(factories),
    )
  ).toString() as Address;
  await setDepositSubsidyConfig(l1Client, depositSubsidy, args.subsidy);
  await waitForL1(l1Client, await tokenContract.write.mint([depositSubsidy, args.subsidyBudget]));
  await waitForL1(
    l1Client,
    await l1Client.writeContract({
      address: accountMetadataRegistry,
      abi: AccountMetadataRegistryAbi,
      functionName: 'setResolverOperator',
      args: [
        {
          publicKey: SECP256K1_G,
          l2Address: `0x${'11'.repeat(32)}`,
          url: RESOLVER_URL,
          // The entry names the forwarding table that resolved SIPAs route their sweeps through.
          oxidePortal: forwardingTable,
        },
      ],
    }),
  );

  return {
    token,
    verifier,
    nameRegistry,
    accountMetadataRegistry,
    accountFactory,
    namePortal,
    depositSIPAFactory,
    registrationSIPAFactory,
    depositSIPAImplementation,
    registrationSIPAImplementation,
    sipaResolver,
    portal: portalAddress,
    forwardingTable,
    resolverOperator: l1Client.account.address,
    depositSubsidy,
    operationExecutor,
  };
}

/** The terms of a RegistrationController. The portal underlying is the fee token. */
export interface RegistrationTerms {
  /** What a registration deposit must hold on top of the fee. */
  min: bigint;
  /** The whole fee that a registration is charged. The SIPA's sweep fee of it goes to the relayer, and the rest to the
   *  forwarding table's beneficiary. */
  fee: bigint;
}

/** The contracts that registrations and passkey additions settle through, on top of {@link deployDepositL1}. */
export interface DeployedIdentityL1 {
  accountFactory: Address;
  namePortal: Address;
  /** Deployed, but not yet the NameRegistry's controller. */
  registrationController: Address;
  /** Listed in the forwarding table, and on the deposit subsidy with no subsidy. */
  addPasskeySIPAFactory: Address;
  addPasskeySIPAImplementation: Address;
}

/**
 * Deploys what registrations and passkey additions need on top of a deposit path: the canonical EntryPoint that a
 * registration installs the owner's key through, a RegistrationController with `terms`, and the AddPasskey SIPA
 * factory on the deposit path's account factory and name portal. The table lists the AddPasskey factory with its
 * default fees, and the deposit subsidy lists it with a zero ceiling. The caller makes the controller active with
 * `updateRegistrationController`, so that it can first claim names as the domain owner.
 */
export async function deployIdentityL1(
  l1Client: ExtendedViemWalletClient,
  publicClient: PublicClient,
  l1: DeployedDepositL1,
  { terms }: { terms: RegistrationTerms },
): Promise<DeployedIdentityL1> {
  await deployCanonicalEntryPoint(l1Client, publicClient);
  const { accountFactory, namePortal } = l1;
  const registrationController = await deployRegistrationController(
    l1Client,
    publicClient,
    l1.nameRegistry,
    l1.token,
    terms.min,
    terms.fee,
  );
  await setRegistrationFactory(l1Client, publicClient, registrationController, l1.registrationSIPAFactory, true);
  const addPasskeySIPAFactory = await deployAddPasskeySIPAFactory(l1Client, publicClient, {
    accountFactory,
    nameRegistry: l1.nameRegistry,
    namePortal,
    forwardingTable: l1.forwardingTable,
  });
  await addForwardingTableFactories(l1Client, publicClient, l1.forwardingTable, l1.token, [
    { sipaFactory: addPasskeySIPAFactory, beneficiaryFee: 0n, sweepTip: ADD_PASSKEY_SWEEP_FEE },
  ]);
  await setSweepGasCeiling(l1Client, publicClient, l1.depositSubsidy, { sipaFactory: addPasskeySIPAFactory, gas: 0n });
  const addPasskeySIPAImplementation = await readSIPAImplementation(publicClient, addPasskeySIPAFactory);
  return { accountFactory, namePortal, registrationController, addPasskeySIPAFactory, addPasskeySIPAImplementation };
}

/**
 * Derives the L1 address a SIPA will have from the parameters it will be broadcast with, so a test can fund it
 * first, the way a real sender does: a wallet broadcasts the sweep of a SIPA once it holds a deposit. A received
 * deposit's intent is the recipient commitment alone, with no proofs; the SIPA address commits to its keccak.
 */
export async function prepareSipa(
  publicClient: PublicClient,
  l1: Pick<DeployedDepositL1, 'depositSIPAFactory'>,
  args: { recipient: AztecAddress; recoveryCommitment: Fr },
): Promise<{ intentData: Hex; intentHash: Hex; sipa: Address }> {
  const sharedSecretSalt = Fr.random();
  const recipientCommitment = await computeRecipientCommitment(sharedSecretSalt, args.recipient);
  const intentData = encodeDepositIntentData(bytesToHex(recipientCommitment.toBuffer()));
  const intentHash = keccak256(intentData);
  // Resweepable, as every CCIP resolution is.
  const sipa = await predictSIPA(publicClient, l1.depositSIPAFactory, {
    intentHash,
    recoveryCommitment: args.recoveryCommitment.toString() as Hex,
    resweepable: true,
  });
  return { intentData, intentHash, sipa };
}

/**
 * The L1 operation that deploys the deposit SIPA that `prepareSipa` predicted and sweeps `l1.token` from it through
 * the deposit subsidy. A relayer can execute it at once, and it pays the relayer in `l1.token`.
 */
export function buildDepositSweepOperation(
  l1: Pick<
    DeployedDepositL1,
    'token' | 'depositSIPAFactory' | 'depositSIPAImplementation' | 'depositSubsidy' | 'operationExecutor'
  >,
  prepared: { sipa: Address; intentHash: Hex; intentData: Hex },
  args: { recoveryCommitment: Fr },
): BroadcastL1Operation {
  return buildSipaDeployAndSweepOperation({
    sipa: prepared.sipa,
    sipaFactory: l1.depositSIPAFactory,
    deployArgs: {
      implementation: l1.depositSIPAImplementation,
      intentHash: prepared.intentHash,
      recoveryCommitment: args.recoveryCommitment.toString() as Hex,
      resweepable: true,
    },
    sweepArgs: { token: l1.token, relayer: l1.operationExecutor, intentData: prepared.intentData, proofs: '0x' },
    depositSubsidy: l1.depositSubsidy,
    payoutToken: l1.token,
    condition: L1OperationCondition.immediate(),
  });
}

/** The successful receipts of the transactions that swept `sipa`: the txs behind a token Transfer out of the SIPA. */
export async function findSweepReceipts(l1Client: ExtendedViemWalletClient, token: Address, sipa: Address) {
  const transfers = await l1Client.getContractEvents({
    address: token,
    abi: TestERC20Abi,
    eventName: 'Transfer',
    args: { from: sipa },
    fromBlock: 0n,
  });
  // A sweep moves tokens out of the SIPA more than once (the fee and the credit), so each tx is read once.
  const hashes = [...new Set(transfers.map(log => log.transactionHash))];
  const receipts = await Promise.all(hashes.map(hash => l1Client.getTransactionReceipt({ hash })));
  return receipts.filter(receipt => receipt.status === 'success');
}
