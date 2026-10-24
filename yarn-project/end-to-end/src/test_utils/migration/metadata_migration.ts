import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, type ContractFunctionInteraction } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec-labs/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { RegistryContract } from '@aztec-labs/ethereum/contracts';
import type { ViemClient } from '@aztec-labs/ethereum/types';
import { SecretValue } from '@aztec-labs/foundation/config';
import { sha256ToField } from '@aztec-labs/foundation/crypto/sha256';
import { EthAddress } from '@aztec-labs/foundation/eth-address';
import { retryUntil } from '@aztec-labs/foundation/retry';

import {
  CANONICAL_ENTRY_POINT_V08,
  DepositSubsidyAbi,
  ErrorsAbi,
  NamePortalAbi,
  OxidePortalAbi,
  OxidePortalContract,
  type ResolverOperatorArg,
  SIPAAbi,
  type SIPAImplementations,
  type SipaDeployArgs,
  SipaIntent,
  type SweepArgs,
  type UserRecordArg,
  blessForwardingTable,
  buildR1InstallUserOp,
  buildSipaDeployAndSweepOperation,
  claimName,
  deployAccount,
  deployAccountMetadataRegistry,
  deployDepositSubsidy,
  deployNamePortal,
  deployOperationExecutor,
  deployOxideAccountFactory,
  deployRegistrationController,
  deployResolverVerifierAndZkTranscriptLib,
  deploySIPAImplementations,
  deploySIPAResolver,
  encodeDepositIntentData,
  encodeMetadataUpdateProofs,
  encodeSetUserRecord,
  encodeUserRecordMetadata,
  getAccountNonce,
  getAuthKeys,
  getSipaSweeps,
  getUserOpHash,
  getUserRecord,
  handleOps,
  hasUserRecord,
  predictSIPA,
  readMetadataStateHash,
  readResolverOperator,
  readSIPAImplementation,
  readUserAddress,
  setResolverOperator,
  setUserRecord,
  signDomainAuth,
  signK1UserOpHash,
  updateAccountMetadataRegistry,
  updateRegistrationController,
  updateResolver,
  userRecordStateHash,
} from '@oxide/l1-contracts';
import {
  MetadataV2ControllerAbi,
  MetadataV2ControllerBytecode,
} from '@oxide/l1-contracts/abis/MetadataV2Controller.js';
import { MetadataV2RegistryAbi, MetadataV2RegistryBytecode } from '@oxide/l1-contracts/abis/MetadataV2Registry.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { NameNotificationTestContract } from '@oxide/noir-contracts.js/NameNotificationTest';
import { buildRefundFrozenNotesCalldata } from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import {
  type RecordUpdate,
  type RecordWrite,
  buildRecordUpdate,
  buildRecordUpdateOperation,
} from '@oxide/oxide-client/record_update.js';
import { type SipaEvent, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { buildPlainExecutorCall } from '@oxide/oxide-lib/plain_withdrawal_executor.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type SqliteStateStore } from '@oxide/oxide-relayer';
import { computeSharedSecretSalt, deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { expect } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAbiItem,
  getAddress,
  getContract,
  http,
  keccak256,
  toBytes,
  zeroHash,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { P256_N, hashToScalar, privateR1KeyToPublicKey, webAuthnSign } from '../../utils.js';
import { deployTestForwardingTable } from '../deposit/forwarding_table.js';
import { signMetadataUpdate } from '../deposit/identity_sweeps.js';
import { deployCanonicalEntryPoint } from '../l1/entry_point.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice } from '../l1/gas.js';
import { deploy, getL1PrivateKey, getL1RpcUrl } from '../l1/l1.js';
import type { Portal } from '../portal/portal.js';
import { PortalFactory } from '../portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from '../relayer_harness.js';
import {
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  SECONDS_PER_DAY,
  USER_PUBLIC_KEY,
} from '../resolver/name_resolution.js';
import { addRollupAsGovernance } from '../rollup/make_rollup_non_canonical.js';
import { RollupSetup } from '../rollup/rollup_setup.js';

export const AMOUNT = 2000n * 10n ** 18n;
/** The relayer tip that the refund or the withdrawal of the user funds pays. */
export const SOURCE_TIP = 1000n * 10n ** 18n;
/** Less than the source tip alone, so these user funds cannot pay for a migration. */
export const BELOW_FEES_USER_FUNDS = SOURCE_TIP / 2n;
export const SWEEP_ABI = [...SIPAAbi, ...ErrorsAbi] as const;
export const DOMAIN_OWNER = privateKeyToAccount(getL1PrivateKey(L1_DIRECT_WRITE_ACCOUNT_INDEX));
const RELAYER_KEY = getL1PrivateKey(9);
export const RELAYER_ADDRESS = privateKeyToAccount(RELAYER_KEY).address;
const RESOLVER_URL = 'http://resolver.local.invalid';
const [, ...V2_METADATA_PARAMETERS] = getAbiItem({ abi: MetadataV2RegistryAbi, name: 'setTaggedRecord' }).inputs;
const logger = getLogger();

export interface MigrationScenario {
  /**
   * The rollup of the source deployment. `new`: a source rollup that is no longer canonical, so the name moves to the
   * destination rollup. `same`: the destination rollup, so only the Oxide deployment changes.
   */
  rollup: 'new' | 'same';
  schema: 'current' | 'v2';
  /**
   * The user funds in the source deployment before the migration. They decide the funding: `covers-fees` funds pay for
   * the migration, through the frozen refund on a new rollup or through a withdrawal on the same rollup. Otherwise an
   * external L1 transfer pays for it, and `below-fees` funds stay in the source deployment.
   */
  userFunds: 'none' | 'below-fees' | 'covers-fees';
  accountIndex: number;
}

const USER_FUNDS_AMOUNTS: Record<MigrationScenario['userFunds'], bigint> = {
  none: 0n,
  'below-fees': BELOW_FEES_USER_FUNDS,
  'covers-fees': AMOUNT,
};

/** A name registered in the source layout, with a signed metadata-update SIPA that moves it to the destination. */
export interface MigrationFixture {
  /** The key the owner account accepts signatures from. */
  bootstrap: PrivateKeyAccount;
  sourceRecipient: AztecAddress;
  recipient: AztecAddress;
  /** How the SIPA gets its tokens: an external L1 transfer, or the refund or the withdrawal of the user funds. */
  funding: 'external' | 'refund' | 'withdrawal';
  userFundsAmount: bigint;
  externalFundingAmount: bigint;
  /** The rollup of the source deployment. */
  sourceRollup: RollupSetup;
  source: Portal;
  /**
   * The broadcaster of the source deployment. Only a source on the destination rollup has one, because the relayer
   * finalizes withdrawals only on its own rollup.
   */
  sourceBroadcaster?: BroadcasterContract;
  destination: Portal;
  owner: Address;
  nameHash: Hex;
  sourceRegistry: Address;
  sourceRecord: UserRecordArg;
  sourceOperator: ResolverOperatorArg;
  /** The same address as `sourceRegistry` for the current schema. */
  destinationRegistry: Address;
  namePortal: Address;
  controller: Address;
  /** The destination table that lists the destination portal. The factory approves it. */
  forwardingTable: Address;
  implementations: SIPAImplementations;
  record: UserRecordArg;
  tag: Hex;
  metadata: Hex;
  /** The destination registry's write of `record`, for a record update by user operation. */
  write: RecordWrite;
  /** The P-256 key of the owner's passkey, if it has one. An account with a passkey accepts only WebAuthn. */
  passkey?: bigint;
  sharedSecretSalt: Fr;
  recipientCommitment: Hex;
  intentData: Hex;
  intentHash: Hex;
  deployArgs: SipaDeployArgs;
  sipa: Address;
  signature: Hex;
  sweepArgs: SweepArgs;
  depositSubsidy: EthAddress;
  executor: EthAddress;
  metadataOperation: BroadcastL1Operation;
  metadataOperationId: Hex;
}

/** The source deployment that a name's record points at before the migration. */
export interface NameSource {
  /** The user's L2 address in the source deployment. */
  recipient: AztecAddress;
  rollupVersion: bigint;
  /** The L2 address of the source resolver operator. */
  operatorL2Address: AztecAddress;
  portal: Address;
}

type SourceFields =
  | 'funding'
  | 'userFundsAmount'
  | 'externalFundingAmount'
  | 'sourceRollup'
  | 'source'
  | 'sourceBroadcaster';
type SipaFields =
  | 'sharedSecretSalt'
  | 'recipientCommitment'
  | 'intentData'
  | 'intentHash'
  | 'deployArgs'
  | 'sipa'
  | 'signature'
  | 'sweepArgs'
  | 'depositSubsidy'
  | 'metadataOperation'
  | 'metadataOperationId';

/** A name registered in the source layout, with a signed metadata-update SIPA that moves it to the destination. */
export type NameMigration = Omit<MigrationFixture, SourceFields>;

/** A name registered in the source layout, with the record that moves it to the destination. */
export type NameRecord = Omit<MigrationFixture, SourceFields | SipaFields>;

/** A tag-only account: a name and a source deployment that holds no funds of the user. */
export type RecordMigrationFixture = NameRecord & Pick<MigrationFixture, 'sourceRollup' | 'source'>;

/** What a relayer for a migration scenario needs from its fixture. */
type RelayerFixture = Pick<
  MigrationFixture,
  'source' | 'sourceRollup' | 'destination' | 'destinationRegistry' | 'executor'
> &
  Partial<Pick<MigrationFixture, 'sourceBroadcaster' | 'depositSubsidy'>>;

type SourceLayout = Pick<
  MigrationFixture,
  'bootstrap' | 'owner' | 'nameHash' | 'sourceRecipient' | 'sourceRegistry' | 'sourceRecord' | 'sourceOperator'
>;

type DestinationStack = Pick<
  MigrationFixture,
  'namePortal' | 'destinationRegistry' | 'controller' | 'forwardingTable' | 'implementations'
>;

function encodeDestinationMetadata(schema: MigrationScenario['schema'], record: UserRecordArg, tag: Hex): Hex {
  return schema === 'v2'
    ? encodeAbiParameters(V2_METADATA_PARAMETERS, [record, tag])
    : encodeUserRecordMetadata(record);
}

/** The destination registry's write of `record`: the call that the account makes, and the state hash after it. */
function destinationWrite(schema: MigrationScenario['schema'], owner: Address, record: UserRecordArg, tag: Hex) {
  const data =
    schema === 'v2'
      ? encodeFunctionData({ abi: MetadataV2RegistryAbi, functionName: 'setTaggedRecord', args: [owner, record, tag] })
      : encodeSetUserRecord(owner, record);
  return { data, stateHash: keccak256(encodeDestinationMetadata(schema, record, tag)) };
}

/** The content of the NamePortal message that proves the account of `bootstrap` holds `nameHash`. */
export function nameNotificationContentHash(bootstrap: Address, nameHash: Hex): Fr {
  return sha256ToField([Buffer.from(toBytes(encodePacked(['address', 'bytes32'], [bootstrap, nameHash])))]);
}

/** Waits until the relayer stores the operation, in any status. */
export function waitForOperation(
  relayer: RelayerHarness,
  operationId: Hex,
  label: string,
  store: SqliteStateStore = relayer.store,
) {
  return retryUntil(
    async () => {
      relayer.assertHealthy();
      return await store.getPendingL1Operation(operationId);
    },
    `${label} discovery`,
    60,
    1,
  );
}

export function waitForOperationStatus(
  relayer: RelayerHarness,
  operationId: Hex,
  label: string,
  status: 'executed' | 'dropped',
  store: SqliteStateStore = relayer.store,
) {
  return retryUntil(
    async () => {
      relayer.assertHealthy();
      const operation = await store.getPendingL1Operation(operationId);
      if (!operation || operation.status === 'waiting' || operation.status === 'pending') {
        return undefined;
      }
      if (operation.status !== status) {
        throw new Error(`${label} reached ${operation.status} (${operation.lastReason}), not ${status}`);
      }
      return operation;
    },
    `${label} ${status}`,
    180,
    1,
  );
}

function sourceAztecRegistry(sourceSetup: RollupSetup): Address {
  return sourceSetup.context.deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address;
}

async function stopSetups(setup: RollupSetup | undefined, sourceSetup: RollupSetup): Promise<void> {
  // The source setup owns the shared Anvil, so it stops last.
  try {
    await setup?.teardown();
  } finally {
    await sourceSetup.teardown();
  }
}

/**
 * Two rollups on one Anvil in the production registry layout: a source rollup that the Aztec Registry no longer
 * points at, and a canonical destination rollup. The NameRegistry and the SIPAFactory come from the source setup.
 * A same-rollup scenario deploys its source on the destination rollup.
 */
export class MetadataMigrationHarness {
  private resolver?: Promise<Address>;

  private constructor(
    readonly sourceSetup: RollupSetup,
    readonly setup: RollupSetup,
    readonly publicClient: PublicClient,
    readonly chainId: bigint,
    readonly rollupVersion: bigint,
    readonly nameRegistry: Address,
    readonly sipaFactory: Address,
    readonly accountFactory: Address,
    readonly broadcaster: BroadcasterContract,
    readonly notification: NameNotificationTestContract,
    /** The Aztec Registry that the NamePortal sends through: the one that names the canonical rollup. */
    readonly aztecRegistry: Address,
  ) {}

  static async create(): Promise<MetadataMigrationHarness> {
    // Every case has its own account index, up to the last record-update case. Automine does not prove, so with the
    // default one-epoch proof window the archiver prunes each chain mid-suite.
    const sourceSetup = await RollupSetup.create({
      accounts: { amount: 15 },
      setupOptions: { aztecProofSubmissionEpochs: 16 },
    });
    let setup: RollupSetup | undefined;
    try {
      setup = await RollupSetup.create({
        accounts: { amount: 15 },
        setupOptions: {
          l1RpcUrls: [getL1RpcUrl(sourceSetup)],
          // Both rollups share one Anvil. Without its own key, this publisher also uses account 0 and races on nonces.
          sequencerPublisherPrivateKeys: [new SecretValue(getL1PrivateKey(8))],
          aztecProofSubmissionEpochs: 16,
        },
      });
      expect(setup.context.deployL1ContractsValues.rollupVersion).not.toBe(
        sourceSetup.context.deployL1ContractsValues.rollupVersion,
      );
      expect(setup.rollup.address).not.toBe(sourceSetup.rollup.address);
      expect(setup.context.deployL1ContractsValues.l1ContractAddresses.inboxAddress.toString()).not.toBe(
        sourceSetup.context.deployL1ContractsValues.l1ContractAddresses.inboxAddress.toString(),
      );
      const publicClient = MetadataMigrationHarness.publicClientOf(setup);
      // Production has one Aztec Registry. Governance adds the destination rollup to it, so anyone can freeze a source portal.
      const aztecRegistry = new RegistryContract(
        publicClient as unknown as ViemClient,
        sourceAztecRegistry(sourceSetup),
      );
      expect(await aztecRegistry.getOwner()).toEqual((await aztecRegistry.getGovernanceAddresses()).governanceAddress);
      await addRollupAsGovernance(sourceSetup, EthAddress.fromString(setup.rollup.address));
      expect((await aztecRegistry.getCanonicalAddress()).toString()).toBe(setup.rollup.address.toLowerCase());
      return await MetadataMigrationHarness.deploy(sourceSetup, setup, sourceAztecRegistry(sourceSetup));
    } catch (err) {
      await stopSetups(setup, sourceSetup);
      throw err;
    }
  }

  /**
   * A harness whose destination rollup is `setup`, for a source that runs elsewhere.
   */
  static forDestination(setup: RollupSetup, aztecRegistry: Address): Promise<MetadataMigrationHarness> {
    return MetadataMigrationHarness.deploy(setup, setup, aztecRegistry);
  }

  private static publicClientOf(setup: RollupSetup): PublicClient {
    return createPublicClient({
      chain: setup.context.deployL1ContractsValues.l1Client.chain,
      transport: http(getL1RpcUrl(setup)),
      ccipRead: false,
    });
  }

  /** Deploys the L2 broadcaster, the name notification contract and the account factory on the destination. */
  private static async deploy(
    sourceSetup: RollupSetup,
    setup: RollupSetup,
    aztecRegistry: Address,
  ): Promise<MetadataMigrationHarness> {
    const { accounts, wallet, deployL1ContractsValues } = setup.context;
    const publicClient = MetadataMigrationHarness.publicClientOf(setup);
    const broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;
    const notification = (await NameNotificationTestContract.deploy(wallet).send({ from: accounts[0] })).contract;
    const accountFactory = await deployOxideAccountFactory(deployL1ContractsValues.l1Client, publicClient);
    // A passkey install and a record update run through the canonical EntryPoint. The rollups share one Anvil.
    const entryPointCode = await publicClient.getCode({ address: CANONICAL_ENTRY_POINT_V08 });
    if (!entryPointCode || entryPointCode === '0x') {
      await deployCanonicalEntryPoint(deployL1ContractsValues.l1Client, publicClient);
    }
    return new MetadataMigrationHarness(
      sourceSetup,
      setup,
      publicClient,
      BigInt(deployL1ContractsValues.l1Client.chain.id),
      BigInt(deployL1ContractsValues.rollupVersion),
      sourceSetup.nameRegistry.toString() as Address,
      sourceSetup.sipaFactory.toString() as Address,
      accountFactory,
      broadcaster,
      notification,
      aztecRegistry,
    );
  }

  teardown(): Promise<void> {
    return stopSetups(this.setup, this.sourceSetup);
  }

  /** Freezes the portal after its rollup is replaced. */
  async freezeAfterRollupChange(portal: Portal): Promise<void> {
    const caller = privateKeyToAccount(generatePrivateKey());
    await this.sourceSetup.context.cheatCodes.eth.setBalance(caller.address, 10n ** 18n);
    const client = createExtendedL1Client([getL1RpcUrl(this.sourceSetup)], caller, this.publicClient.chain);
    await new OxidePortalContract(client as unknown as ViemClient, portal.portal.address).freeze({
      waitForReceipt: true,
    });
    await portal.getFrozenArchiveRoot();
  }

  /**
   * Registers a name in the source layout, deploys the destination controller stack, and signs a metadata-update
   * SIPA that moves the name's record to the destination deployment.
   */
  async prepareMigration(scenario: MigrationScenario): Promise<MigrationFixture> {
    const { rollup, schema, userFunds } = scenario;
    const funding: MigrationFixture['funding'] =
      userFunds !== 'covers-fees' ? 'external' : rollup === 'same' ? 'withdrawal' : 'refund';
    logger.info(`Starting ${schema} metadata migration on the ${rollup} rollup with ${funding} funding`);
    const userFundsAmount = USER_FUNDS_AMOUNTS[userFunds];
    const externalFundingAmount = funding === 'external' ? AMOUNT : 0n;
    const { sourceRollup, source, args } = await this.deployMigrationPortals(
      scenario,
      userFundsAmount + externalFundingAmount,
    );
    const { accounts, wallet } = this.setup.context;
    const sourceBroadcaster =
      rollup === 'same' ? (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract : undefined;
    const migration = await this.prepareNameMigration(args);
    expectSameRollupKeepsAddress(rollup, migration);
    return {
      funding,
      userFundsAmount,
      externalFundingAmount,
      sourceRollup,
      source,
      sourceBroadcaster,
      ...migration,
    };
  }

  /**
   * A tag-only account: registers a name in the source layout with no funds of the user, and deploys the destination
   * controller stack. The owner gets a passkey, so only a WebAuthn signature moves its record.
   */
  async prepareRecordMigration(
    scenario: Pick<MigrationScenario, 'rollup' | 'schema' | 'accountIndex'>,
  ): Promise<RecordMigrationFixture> {
    const { sourceRollup, source, args } = await this.deployMigrationPortals(scenario, 0n);
    logger.info(`Starting ${scenario.schema} record update on the ${scenario.rollup} rollup with no funds`);
    const record = await this.prepareNameRecord({ ...args, passkey: true });
    expectSameRollupKeepsAddress(scenario.rollup, record);
    return { sourceRollup, source, ...record };
  }

  /** The source portal with `mintAmount` of a new token, a destination portal of that token, and the name's source. */
  private async deployMigrationPortals(
    { rollup, schema, accountIndex }: Pick<MigrationScenario, 'rollup' | 'schema' | 'accountIndex'>,
    mintAmount: bigint,
  ) {
    const sourceRollup = rollup === 'same' ? this.setup : this.sourceSetup;
    const source = await new PortalFactory(sourceRollup).deployPortal({ mintAmount });
    const destination = await new PortalFactory(this.setup).deployPortal({ token: source.token });
    const args = {
      schema,
      accountIndex,
      source: {
        recipient: sourceRollup.context.accounts[accountIndex],
        rollupVersion: BigInt(sourceRollup.context.deployL1ContractsValues.rollupVersion),
        operatorL2Address: sourceRollup.context.accounts[0],
        portal: source.portal.address.toChecksumString() as Address,
      },
      token: source.token.address,
      destination,
      recipient: this.setup.context.accounts[accountIndex],
    };
    return { sourceRollup, source, destination, args };
  }

  /**
   * Registers a name whose record points at `source`, deploys the destination controller stack, and signs a
   * metadata-update SIPA that moves the record to `recipient` on `destination`.
   */
  async prepareNameMigration(args: NameRecordArgs): Promise<NameMigration> {
    const { token, destination, recipient } = args;
    const name = await this.prepareNameRecord(args);
    const { owner, bootstrap, controller, destinationRegistry, implementations, forwardingTable, namePortal } = name;
    const intent = await signMetadataUpdate(this.publicClient, {
      chainId: this.chainId,
      nameRegistry: this.nameRegistry,
      sipaFactory: this.sipaFactory,
      implementation: implementations.updateMetadataSIPAImplementation,
      forwardingTable,
      metadataRegistry: destinationRegistry,
      rollupVersion: this.rollupVersion,
      owner,
      bootstrap,
      recipient,
      metadata: name.metadata,
      expectedStateHash: await readMetadataStateHash(this.publicClient, controller, owner),
      namePortal,
      namePortalRecipient: this.notification.address.toString() as Hex,
    });
    const operation = await this.buildMetadataOperation({
      token,
      destination,
      sipa: intent.sipa,
      deployArgs: intent.deployArgs,
      intentData: intent.intentData,
      signature: intent.signature,
      executor: name.executor,
      forwardingTable,
    });
    return { ...name, ...intent, ...operation };
  }

  /**
   * Registers a name whose record points at `source`, deploys the destination controller stack, and builds the record
   * that moves the name to `recipient` on `destination`. With `passkey`, the owner gets a passkey.
   */
  async prepareNameRecord(args: NameRecordArgs & { passkey?: boolean }): Promise<NameRecord> {
    const { schema, accountIndex, source, token, destination, recipient } = args;
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    const sourceLayout = await this.deploySourceLayout({ schema, accountIndex }, source, token);
    const stack = await this.deployDestinationStack(schema, sourceLayout, token, destination, args.implementations);

    const record: UserRecordArg = {
      ...sourceLayout.sourceRecord,
      l2Address: recipient.toString() as Hex,
      rollupVersion: this.rollupVersion,
      publicKey: USER_PUBLIC_KEY.toCoordinates(),
    };
    const tag = keccak256(toBytes(`destination-${accountIndex}`));
    const metadata = encodeDestinationMetadata(schema, record, tag);
    expect(await hasUserRecord(this.publicClient, stack.destinationRegistry, sourceLayout.owner)).toBe(
      schema === 'current',
    );
    expect(await readMetadataStateHash(this.publicClient, stack.controller, sourceLayout.owner)).toBe(
      schema === 'current' ? userRecordStateHash(sourceLayout.sourceRecord) : zeroHash,
    );
    const write = destinationWrite(schema, sourceLayout.owner, record, tag);
    expect(write.stateHash).toBe(keccak256(metadata));
    const executor = args.executor ?? (await deployOperationExecutor(l1Client));
    const passkey = args.passkey ? await this.installPasskey(sourceLayout) : undefined;
    return { recipient, destination, record, tag, metadata, write, executor, passkey, ...sourceLayout, ...stack };
  }

  /** Installs a passkey on the owner, signed by its bootstrap key. Then the owner accepts only WebAuthn. */
  private async installPasskey({ owner, bootstrap, nameHash }: Pick<NameRecord, 'owner' | 'bootstrap' | 'nameHash'>) {
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    const passkey = hashToScalar(`passkey:${nameHash}`, P256_N);
    const nonce = await getAccountNonce(this.publicClient, CANONICAL_ENTRY_POINT_V08, owner);
    const install = buildR1InstallUserOp(owner, nonce, privateR1KeyToPublicKey(passkey), '0x');
    install.signature = await signK1UserOpHash(
      bootstrap,
      await getUserOpHash(this.publicClient, CANONICAL_ENTRY_POINT_V08, install),
    );
    await handleOps(l1Client, this.publicClient, CANONICAL_ENTRY_POINT_V08, [install], l1Client.account.address, {
      waitForReceipt: true,
    });
    expect(await getAuthKeys(this.publicClient, owner)).toHaveLength(1);
    return passkey;
  }

  /**
   * The wallet's record update of `fixture`, before the signature. `record` and `write` replace the fixture's, for
   * an update that must fail.
   */
  recordUpdate(fixture: NameRecord, change?: { record: UserRecordArg; write: RecordWrite }): Promise<RecordUpdate> {
    return buildRecordUpdate(this.publicClient, {
      owner: fixture.owner,
      metadataRegistry: fixture.destinationRegistry,
      namePortal: fixture.namePortal,
      namePortalRecipient: this.notification.address,
      rollupVersion: this.rollupVersion,
      record: change?.record ?? fixture.record,
      write: change?.write ?? fixture.write,
      passkey: privateR1KeyToPublicKey(passkeyOf(fixture)),
    });
  }

  /** The passkey's WebAuthn assertion of `update`. */
  signRecordUpdate(fixture: NameRecord, update: RecordUpdate) {
    return webAuthnSign(passkeyOf(fixture), update.userOpHash);
  }

  /** The L1 operation of a signed record update through the canonical EntryPoint, paid in `payoutToken`. */
  recordUpdateOperation(fixture: NameRecord, update: RecordUpdate, payoutToken = fixture.destination.token.address) {
    return buildRecordUpdateOperation(this.publicClient, update, this.signRecordUpdate(fixture, update), {
      target: CANONICAL_ENTRY_POINT_V08,
      payoutToken,
    });
  }

  /** The recipient broadcasts `operation` on `broadcaster` in one L2 transaction. */
  broadcastRecordUpdate(
    fixture: Pick<NameRecord, 'recipient'>,
    operation: BroadcastL1Operation,
    broadcaster: BroadcasterContract = this.broadcaster,
  ) {
    return broadcastL1Operation(broadcaster, operation).send({ from: fixture.recipient });
  }

  /** The wallet's steps: builds, signs, simulates and broadcasts the record update of `fixture`. */
  async sendRecordUpdate(
    fixture: NameRecord,
    options: { payoutToken?: Address; broadcaster?: BroadcasterContract } = {},
  ) {
    const update = await this.recordUpdate(fixture);
    const operation = await this.recordUpdateOperation(fixture, update, options.payoutToken);
    const { receipt } = await this.broadcastRecordUpdate(fixture, operation, options.broadcaster);
    return { update, operation, operationId: computeL1OperationId(operation), receipt };
  }

  /** Logs the validation and execution gas of the record update in `txHash`, from a call trace. */
  async logRecordUpdateGas(txHash: Hex, update: RecordUpdate, label: string): Promise<void> {
    const trace = (await this.publicClient.request({
      method: 'debug_traceTransaction' as never,
      params: [txHash, { tracer: 'callTracer' }] as never,
    })) as CallFrame;
    const owner = update.owner.toLowerCase();
    const calls = flattenCalls(trace).filter(call => call.to?.toLowerCase() === owner);
    const gasOf = (selector: Hex) =>
      calls.filter(call => call.input.startsWith(selector)).map(call => BigInt(call.gasUsed));
    logger.info(
      `record-update-gas ${label} validation=${gasOf(VALIDATE_USER_OP_SELECTOR)} ` +
        `execution=${gasOf(update.userOp.callData.slice(0, 10) as Hex)} tx=${txHash}`,
    );
  }

  /** The recipient's SIPA notification and the metadata operation broadcast, in one mutable list of calls. */
  migrationCalls(fixture: MigrationFixture) {
    const { destination, recipient, sharedSecretSalt, intentHash, metadataOperation } = fixture;
    return [
      notifySipaRecipient(destination.contract, recipient, { sharedSecretSalt, resweepable: false, intentHash }),
      broadcastL1Operation(this.broadcaster, metadataOperation),
    ];
  }

  /**
   * Starts the production relayer for the scenario. A record update pays nothing, so it needs `allowUnprofitable`, as
   * on mainnet. Every other scenario keeps the production profit policy.
   */
  async startRelayer(
    fixture: RelayerFixture,
    { allowUnprofitable = false }: { allowUnprofitable?: boolean } = {},
  ): Promise<RelayerHarness> {
    const { source, sourceRollup, sourceBroadcaster, destination, destinationRegistry, executor } = fixture;
    const depositSubsidy = fixture.depositSubsidy ?? destination.depositSubsidyAddress;
    // Both rollups share one Anvil and so one feed. At this price the source tip and the production metadata sweep fee
    // clear the relayer's floor.
    await setEthUsdPrice(this.setup, FLOOR_CLEARING_ETH_USD);
    return await RelayerHarness.start({
      rollupSetup: this.setup,
      tempDirPrefix: 'oxide-metadata-migration-',
      relayerPrivateKey: RELAYER_KEY,
      // Only a withdrawal from the source portal needs an enclave signature.
      teeSigner: source.signer,
      // The NameRegistry and the SIPAFactory come from the source setup, not from the destination setup.
      deployment: relayerDeploymentFor(destination, this.setup, {
        nameRegistry: this.nameRegistry,
        sipaFactory: this.sipaFactory,
        accountMetadataRegistry: destinationRegistry,
        broadcaster: this.broadcaster.address.toString(),
        depositSubsidy: depositSubsidy.toString(),
        operationExecutor: executor.toString(),
      }),
      // A worker for the source deployment finalizes the withdrawal from the source portal.
      historical: sourceBroadcaster
        ? [
            relayerDeploymentFor(source, sourceRollup, {
              label: 'source',
              broadcaster: sourceBroadcaster.address.toString(),
              operationExecutor: executor.toString(),
            }),
          ]
        : [],
      config: {
        readL1RpcUrl: getL1RpcUrl(this.setup),
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_METADATA_RELAYER_KEY' },
        l1OperationsPollIntervalMs: 1000,
        disableSubmission: false,
        // With the production profit policy, the source tip and the metadata sweep fee have to cover the relayer's gas.
        allowUnprofitable,
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
  }

  /** Deposits `userFundsAmount` into the source portal and gives it privately to the source recipient. */
  async depositOnSource(fixture: MigrationFixture): Promise<void> {
    const { sourceRollup, source, sourceRecipient, userFundsAmount } = fixture;
    const depositSecret = Fr.random();
    const sender = sourceRollup.context.accounts[0];
    const deposit = await source.deposit(sender, userFundsAmount, depositSecret);
    await sourceRollup.makeInboxMessageConsumable(deposit.event!.messageKey);
    await source.storeDeposit(sender, userFundsAmount, depositSecret, deposit.event!.leafIndex);
    const materialized = await source.transfer(sender, sourceRecipient, userFundsAmount);
    await sourceRollup.waitForReceiptProven(materialized);
  }

  /**
   * One L2 tx from the recipient: it withdraws the user funds to the SIPA, broadcasts the withdrawal through the
   * source broadcaster, and sends `calls`.
   */
  async sendWithdrawalMigration(fixture: MigrationFixture, calls: ContractFunctionInteraction[]) {
    const { source, sourceBroadcaster, recipient, sipa, userFundsAmount } = fixture;
    if (!sourceBroadcaster) {
      throw new Error('Only a source on the destination rollup can withdraw to the SIPA');
    }
    // The wallet builds the finalization request after the TEE signs, and the relayer turns it into the portal call.
    const { receipt, withdrawals } = await source
      .withdrawOps(recipient, EthAddress.fromString(sipa), userFundsAmount, SOURCE_TIP, 0n, sourceBroadcaster)
      .submit(recipient, calls);
    return { receipt, operationId: withdrawals[0].finalizationRequest!.operationId };
  }

  /** The operation that refunds the source recipient's frozen note into the SIPA and tips the executor. */
  async buildRefundOperation(fixture: MigrationFixture): Promise<BroadcastL1Operation> {
    const { sourceRollup, source, sourceRecipient, sipa, executor } = fixture;
    const { aztecNode } = sourceRollup.context;
    const notesToRefund = await getRefundableFrozenNotes(
      source.portal,
      source.contract,
      aztecNode,
      sourceRecipient,
      source.resolveSpendMetadata,
    );
    expect(notesToRefund).toHaveLength(1);
    expect(notesToRefund[0].amount.toBigInt()).toBe(AMOUNT);
    const calldata = await buildRefundFrozenNotesCalldata(
      {
        portal: source.portal,
        chain: aztecNode,
        signer: source.signer,
        l2Token: source.contract.address,
      },
      {
        executorCall: buildPlainExecutorCall({
          executor: source.plainWithdrawalExecutor.address,
          recipient: EthAddress.fromString(sipa),
          relayerTip: SOURCE_TIP,
          tipRecipient: executor,
        }),
        notesToRefund,
        owner: sourceRollup.passkeyAccount(sourceRecipient),
        resolveSpendMetadata: source.resolveSpendMetadata,
      },
    );
    return {
      target: source.portal.address,
      payoutToken: EthAddress.fromString(source.token.address),
      calldata: Buffer.from(calldata.slice(2), 'hex'),
      condition: L1OperationCondition.immediate(),
    };
  }

  /** Two notifications to the recipient: one with a wrong salt, one with a wrong intent hash. */
  async sendForgedNotifications(fixture: MigrationFixture, forgedSalt: Fr, forgedIntentHash: Hex): Promise<void> {
    const { destination, recipient, sharedSecretSalt, intentHash } = fixture;
    const { accounts, wallet } = this.setup.context;
    await new BatchCall(wallet, [
      notifySipaRecipient(destination.contract, recipient, {
        sharedSecretSalt: forgedSalt,
        resweepable: false,
        intentHash,
      }),
      notifySipaRecipient(destination.contract, recipient, {
        sharedSecretSalt,
        resweepable: false,
        intentHash: forgedIntentHash,
      }),
    ]).send({ from: accounts[0] });
  }

  /** The destination portal deposits to the fixture's recipient commitment. */
  depositEvents(fixture: MigrationFixture) {
    return getContract({
      address: fixture.destination.portal.address.toString() as Address,
      abi: OxidePortalAbi,
      client: this.publicClient,
    }).getEvents.Deposit({ recipientCommitment: fixture.recipientCommitment }, { fromBlock: 0n });
  }

  /** The SIPA that a notification to the fixture's recipient names, and its sweeps. */
  async notifiedSweeps(fixture: MigrationFixture, event: SipaEvent) {
    const sipa = await predictSIPA(
      this.publicClient,
      this.sipaFactory,
      fixture.implementations.updateMetadataSIPAImplementation,
      event.intentHash,
      deriveRecoveryCommitment(event.sharedSecretSalt, EthAddress.fromString(fixture.owner)).toString() as Hex,
      this.rollupVersion,
      event.resweepable,
      fixture.forwardingTable,
    );
    return { event, sipa, sweeps: await getSipaSweeps(this.publicClient, sipa) };
  }

  /** The NamePortal notifications for the fixture's owner. */
  nameNotifications(fixture: Pick<MigrationFixture, 'namePortal' | 'owner'>) {
    return getContract({
      address: fixture.namePortal,
      abi: NamePortalAbi,
      client: this.publicClient,
    }).getEvents.NameNotified({ user: fixture.owner }, { fromBlock: 0n });
  }

  /** The SIPA resolver of the NameRegistry. The first call deploys it. */
  destinationResolver(): Promise<Address> {
    this.resolver ??= this.deployDestinationResolver();
    return this.resolver;
  }

  /** Deploys the SIPA resolver with its verifier and makes it the NameRegistry resolver. */
  private async deployDestinationResolver(): Promise<Address> {
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    const { verifier } = await deployResolverVerifierAndZkTranscriptLib(l1Client, this.publicClient);
    const resolver = await deploySIPAResolver(
      l1Client,
      this.publicClient,
      this.nameRegistry,
      this.sipaFactory,
      verifier,
    );
    await updateResolver(l1Client, this.publicClient, this.nameRegistry, resolver);
    return resolver;
  }

  /** The recipient commitment and the deposit SIPA that today's resolution for `nonce` must return. */
  async expectedResolution(
    fixture: Pick<MigrationFixture, 'recipient' | 'owner' | 'implementations' | 'forwardingTable'>,
    nonce: number,
  ) {
    const { recipient, owner, implementations, forwardingTable } = fixture;
    const day = Number((await this.publicClient.getBlock()).timestamp / SECONDS_PER_DAY);
    const salt = computeSharedSecretSalt(USER_PUBLIC_KEY, CIRCUIT_RESOLVER_PRIVATE_KEY, day, nonce);
    const commitment = bytesToHex((await computeRecipientCommitment(salt, recipient)).toBuffer());
    const predicted = await predictSIPA(
      this.publicClient,
      this.sipaFactory,
      implementations.depositSIPAImplementation,
      keccak256(encodeDepositIntentData(commitment)),
      deriveRecoveryCommitment(salt, EthAddress.fromString(owner)).toString() as Hex,
      this.rollupVersion,
      true,
      forwardingTable,
    );
    return { day, commitment, predicted };
  }

  /** The production layout before the migration: an owner account whose name has a record in the source registry. */
  private async deploySourceLayout(
    scenario: Pick<MigrationScenario, 'schema' | 'accountIndex'>,
    source: NameSource,
    token: Address,
  ): Promise<SourceLayout> {
    const { schema, accountIndex } = scenario;
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    const sourceRecipient = source.recipient;
    const bootstrap = privateKeyToAccount(generatePrivateKey());
    const { account: owner } = await deployAccount(
      l1Client,
      this.publicClient,
      this.accountFactory,
      bootstrap.address,
      {
        waitForReceipt: true,
      },
    );
    const sourceRegistry = await deployAccountMetadataRegistry(l1Client, this.publicClient, this.nameRegistry);
    const nameHash = keccak256(toBytes(`migration-${schema}-${accountIndex}.oxide.eth`));
    const deadline = (await this.publicClient.getBlock()).timestamp + 3600n;
    const nonce = BigInt(accountIndex);

    await updateAccountMetadataRegistry(l1Client, this.publicClient, this.nameRegistry, sourceRegistry);
    await this.claimNameAsDomainOwner(owner, nameHash, { nonce, deadline });
    const sourceRecord: UserRecordArg = {
      l2Address: sourceRecipient.toString() as Hex,
      rollupVersion: source.rollupVersion,
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      resolverOperator: DOMAIN_OWNER.address,
    };
    await setUserRecord(l1Client, this.publicClient, sourceRegistry, owner, sourceRecord);
    const sourceTable = await deployTestForwardingTable(l1Client, this.publicClient, {
      rollupVersion: sourceRecord.rollupVersion,
      rows: [{ token, portal: source.portal }],
    });
    const sourceOperator: ResolverOperatorArg = {
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      l2Address: source.operatorL2Address.toString() as Hex,
      url: RESOLVER_URL,
      oxidePortal: getAddress(sourceTable),
    };
    await setResolverOperator(l1Client, this.publicClient, sourceRegistry, sourceOperator);
    expect(await getUserRecord(this.publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
    expect(await readUserAddress(this.publicClient, this.nameRegistry, nameHash)).toBe(owner);
    return { bootstrap, owner, nameHash, sourceRecipient, sourceRegistry, sourceRecord, sourceOperator };
  }

  /** Blesses the domain owner as the registration controller and claims `nameHash` for `owner` with its signature. */
  private async claimNameAsDomainOwner(
    owner: Address,
    nameHash: Hex,
    { nonce, deadline }: { nonce: bigint; deadline: bigint },
  ): Promise<void> {
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    await updateRegistrationController(l1Client, this.publicClient, this.nameRegistry, DOMAIN_OWNER.address);
    const domainAuth = await signDomainAuth(DOMAIN_OWNER, {
      chainId: this.chainId,
      nameRegistry: this.nameRegistry,
      nameHash,
      userAddress: owner,
      nonce,
      deadline,
    });
    await claimName(l1Client, this.publicClient, this.nameRegistry, nameHash, owner, domainAuth);
  }

  /** The controller, SIPA implementations, and resolver operator that the destination rollup settles through. */
  private async deployDestinationStack(
    schema: MigrationScenario['schema'],
    sourceLayout: SourceLayout,
    token: Address,
    destination: Portal,
    existingImplementations?: SIPAImplementations,
  ): Promise<DestinationStack> {
    const { accounts, deployL1ContractsValues } = this.setup.context;
    const { l1Client } = deployL1ContractsValues;
    const { sourceRegistry, sourceRecord, sourceOperator } = sourceLayout;
    const namePortal = await deployNamePortal(
      l1Client,
      this.publicClient,
      this.nameRegistry,
      this.aztecRegistry,
      this.accountFactory,
    );
    const { destinationRegistry, controller } = await this.deployMetadataController(
      schema,
      namePortal,
      token,
      sourceRegistry,
    );
    const forwardingTable = await deployTestForwardingTable(l1Client, this.publicClient, {
      rollupVersion: this.rollupVersion,
      rows: [{ token: destination.token.address, portal: destination.portal.address.toString() as Address }],
    });
    let implementations = existingImplementations;
    if (implementations) {
      await blessForwardingTable(l1Client, this.publicClient, this.sipaFactory, forwardingTable);
    } else {
      implementations = await deploySIPAImplementations(l1Client, this.publicClient, {
        sipaFactory: this.sipaFactory,
        forwardingTable,
        nameRegistry: this.nameRegistry,
      });
    }
    const operator: ResolverOperatorArg = {
      ...sourceOperator,
      l2Address: accounts[0].toString() as Hex,
      oxidePortal: getAddress(forwardingTable),
    };
    await setResolverOperator(l1Client, this.publicClient, destinationRegistry, operator);
    expect(await readResolverOperator(this.publicClient, destinationRegistry, sourceRecord.resolverOperator)).toEqual(
      operator,
    );
    expect(await readResolverOperator(this.publicClient, sourceRegistry, sourceRecord.resolverOperator)).toEqual(
      schema === 'v2' ? sourceOperator : operator,
    );
    return { namePortal, destinationRegistry, controller, forwardingTable, implementations };
  }

  /** Deploys and blesses the destination controller. The v2 schema also moves the NameRegistry to a new registry. */
  private async deployMetadataController(
    schema: MigrationScenario['schema'],
    namePortal: Address,
    token: Address,
    sourceRegistry: Address,
  ): Promise<{ destinationRegistry: Address; controller: Address }> {
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    const controllerArgs = [
      this.nameRegistry,
      this.sipaFactory,
      this.accountFactory,
      namePortal,
      token,
      0n,
      0n,
      DOMAIN_OWNER.address,
    ] as const;
    // The current schema keeps the registry in place, so the migration overwrites the source record.
    let destinationRegistry = sourceRegistry;
    let controller: Address;
    if (schema === 'v2') {
      destinationRegistry = await deploy(l1Client, MetadataV2RegistryAbi, MetadataV2RegistryBytecode, [
        this.nameRegistry,
      ]);
      await updateAccountMetadataRegistry(l1Client, this.publicClient, this.nameRegistry, destinationRegistry);
      controller = await deploy(l1Client, MetadataV2ControllerAbi, MetadataV2ControllerBytecode, [...controllerArgs]);
    } else {
      controller = await deployRegistrationController(l1Client, this.publicClient, ...controllerArgs);
    }
    await updateRegistrationController(l1Client, this.publicClient, this.nameRegistry, controller);
    return { destinationRegistry, controller };
  }

  /** The relayer operation that deploys the SIPA and sweeps it through the deposit subsidy once it holds tokens. */
  private async buildMetadataOperation(args: {
    token: Address;
    destination: Portal;
    sipa: Address;
    deployArgs: SipaDeployArgs;
    intentData: Hex;
    signature: Hex;
    executor: EthAddress;
    forwardingTable: Address;
  }): Promise<Pick<MigrationFixture, 'depositSubsidy' | 'sweepArgs' | 'metadataOperation' | 'metadataOperationId'>> {
    const { token, destination, sipa, deployArgs, intentData, signature, executor, forwardingTable } = args;
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    // The destination setup's DepositSubsidy accepts only SIPAs of that setup's SIPAFactory. The metadata SIPA comes
    // from the source SIPAFactory, which the NameRegistry and every controller share.
    const depositSubsidy = await deployDepositSubsidy(
      l1Client,
      EthAddress.fromString(DOMAIN_OWNER.address),
      destination.portal.address,
      executor,
      this.setup.priceFeed,
      EthAddress.fromString(this.sipaFactory),
    );
    // The deposit subsidy derives the SIPA itself, so it must match the funded one.
    const readSubsidy = (functionName: 'SIPA_FACTORY' | 'ROLLUP_VERSION') =>
      this.publicClient.readContract({
        address: depositSubsidy.toString() as Address,
        abi: DepositSubsidyAbi,
        functionName,
      });
    const [subsidyFactory, subsidyRollupVersion] = await Promise.all([
      readSubsidy('SIPA_FACTORY') as Promise<Address>,
      readSubsidy('ROLLUP_VERSION') as Promise<bigint>,
    ]);
    const derivedSipa = await predictSIPA(
      this.publicClient,
      subsidyFactory,
      await readSIPAImplementation(this.publicClient, subsidyFactory, SipaIntent.UpdateMetadata),
      deployArgs.intentHash,
      deployArgs.recoveryCommitment,
      subsidyRollupVersion,
      deployArgs.resweepable,
      forwardingTable,
    );
    expect(derivedSipa.toLowerCase()).toBe(sipa.toLowerCase());
    const sweepArgs: SweepArgs = {
      token,
      relayer: executor.toString() as Address,
      intentData,
      proofs: encodeMetadataUpdateProofs(signature),
    };
    const metadataOperation = buildSipaDeployAndSweepOperation({
      sipa,
      sipaFactory: this.sipaFactory,
      intent: SipaIntent.UpdateMetadata,
      deployArgs,
      sweepArgs,
      depositSubsidy: depositSubsidy.toString() as Address,
      payoutToken: token,
      condition: L1OperationCondition.balance(EthAddress.fromString(token), EthAddress.fromString(sipa)),
    });
    return {
      depositSubsidy,
      sweepArgs,
      metadataOperation,
      metadataOperationId: computeL1OperationId(metadataOperation),
    };
  }
}

/** The arguments of a name record: its source, the destination, and the L2 recipient. */
interface NameRecordArgs {
  schema: MigrationScenario['schema'];
  accountIndex: number;
  source: NameSource;
  token: Address;
  destination: Portal;
  recipient: AztecAddress;
  implementations?: SIPAImplementations;
  executor?: EthAddress;
}

/** A same-rollup migration changes only the deployment, so the account keeps its L2 address and rollup version. */
function expectSameRollupKeepsAddress(
  rollup: MigrationScenario['rollup'],
  name: Pick<NameRecord, 'record' | 'sourceRecord'>,
) {
  if (rollup === 'same') {
    expect(name.record.l2Address).toBe(name.sourceRecord.l2Address);
    expect(name.record.rollupVersion).toBe(name.sourceRecord.rollupVersion);
  }
}

function passkeyOf(fixture: Pick<NameRecord, 'passkey' | 'owner'>): bigint {
  if (fixture.passkey === undefined) {
    throw new Error(`The account ${fixture.owner} has no passkey`);
  }
  return fixture.passkey;
}

/** A frame of a `callTracer` trace. */
interface CallFrame {
  to?: string;
  input: Hex;
  gasUsed: Hex;
  calls?: CallFrame[];
}

function flattenCalls(frame: CallFrame): CallFrame[] {
  return [frame, ...(frame.calls ?? []).flatMap(flattenCalls)];
}

/** The selector of `validateUserOp`, which the EntryPoint calls on the account to check the signature. */
const VALIDATE_USER_OP_SELECTOR: Hex = '0x19822f7c';
