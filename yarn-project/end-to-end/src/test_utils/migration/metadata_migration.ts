import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { BatchCall, type ContractFunctionInteraction } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { RegistryContract } from '@aztec/ethereum/contracts';
import type { ViemClient } from '@aztec/ethereum/types';
import { SecretValue } from '@aztec/foundation/config';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { RegistryAbi } from '@aztec/l1-artifacts/RegistryAbi';

import {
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
  encodeMetadataUpdateIntentData,
  encodeMetadataUpdateProofs,
  encodeUserRecordMetadata,
  encodeWithdrawalBroadcast,
  getSipaSweeps,
  getUserRecord,
  hasUserRecord,
  metadataUpdateDigest,
  oxideAccountPersonalSignDigest,
  predictSIPA,
  readMetadataStateHash,
  readResolverOperator,
  readSIPAImplementation,
  readUserAddress,
  setResolverOperator,
  setUserRecord,
  signDomainAuth,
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
import { buildRefundFrozenNotesPortalCalldata } from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import { type SipaEvent, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { buildPlainExecutorCall } from '@oxide/oxide-lib/plain_withdrawal.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE, type SqliteStateStore } from '@oxide/oxide-relayer';
import { computeSharedSecretSalt, deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';

import { expect } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  getAbiItem,
  getContract,
  http,
  keccak256,
  parseAbiParameters,
  toBytes,
  toFunctionSelector,
  zeroHash,
} from 'viem';
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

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
import { RollupSetup } from '../rollup/rollup_setup.js';

export const AMOUNT = 2000n * 10n ** 18n;
/** The relayer tip that the refund or the withdrawal of the user funds pays. */
export const SOURCE_TIP = 1000n * 10n ** 18n;
/** Less than the source tip alone, so these user funds cannot pay for a migration. */
export const BELOW_FEES_USER_FUNDS = SOURCE_TIP / 2n;
export const FPC_CUT = 10n ** 17n;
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
   * settles withdrawals only on its own rollup.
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
  implementations: SIPAImplementations;
  record: UserRecordArg;
  tag: Hex;
  metadata: Hex;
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

type SourceLayout = Pick<
  MigrationFixture,
  'bootstrap' | 'owner' | 'nameHash' | 'sourceRecipient' | 'sourceRegistry' | 'sourceRecord' | 'sourceOperator'
>;

type DestinationStack = Pick<MigrationFixture, 'namePortal' | 'destinationRegistry' | 'controller' | 'implementations'>;

type SignedMetadataUpdate = Pick<
  MigrationFixture,
  'sharedSecretSalt' | 'recipientCommitment' | 'intentData' | 'intentHash' | 'deployArgs' | 'sipa' | 'signature'
>;

function encodeDestinationMetadata(schema: MigrationScenario['schema'], record: UserRecordArg, tag: Hex): Hex {
  return schema === 'v2'
    ? encodeAbiParameters(V2_METADATA_PARAMETERS, [record, tag])
    : encodeUserRecordMetadata(record);
}

/** The content of the NamePortal message that proves `owner` holds `nameHash`. */
export function nameNotificationContentHash(owner: Address, nameHash: Hex): Fr {
  return sha256ToField([
    Buffer.from(
      toBytes(
        concatHex([
          toFunctionSelector('name_ownership_verified(address,bytes32)'),
          encodeAbiParameters(parseAbiParameters('address,bytes32'), [owner, nameHash]),
        ]),
      ),
    ),
  ]);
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
  ) {}

  static async create(): Promise<MetadataMigrationHarness> {
    // Automine does not prove, so with the default one-epoch proof window the archiver prunes each chain mid-suite.
    const sourceSetup = await RollupSetup.create({
      numberOfAccounts: 8,
      setupOptions: { aztecProofSubmissionEpochs: 16 },
    });
    let setup: RollupSetup | undefined;
    try {
      setup = await RollupSetup.create({
        numberOfAccounts: 10,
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
      const { accounts, wallet, deployL1ContractsValues } = setup.context;
      const publicClient = createPublicClient({
        chain: deployL1ContractsValues.l1Client.chain,
        transport: http(getL1RpcUrl(setup)),
        ccipRead: false,
      });
      // Production has one Aztec Registry. Governance adds the destination rollup to it, so anyone can freeze a source portal.
      const { cheatCodes } = sourceSetup.context;
      const aztecRegistry = new RegistryContract(
        publicClient as unknown as ViemClient,
        sourceAztecRegistry(sourceSetup),
      );
      const governance = await aztecRegistry.getOwner();
      expect(governance).toEqual((await aztecRegistry.getGovernanceAddresses()).governanceAddress);
      await cheatCodes.eth.startImpersonating(governance);
      await cheatCodes.eth.setBalance(governance, 10n ** 18n);
      await publicClient.waitForTransactionReceipt({
        hash: await createWalletClient({
          account: governance.toString(),
          chain: deployL1ContractsValues.l1Client.chain,
          transport: http(getL1RpcUrl(sourceSetup)),
        }).writeContract({
          address: aztecRegistry.address.toString(),
          abi: RegistryAbi,
          functionName: 'addRollup',
          args: [setup.rollup.address as Address],
        }),
      });
      await cheatCodes.eth.stopImpersonating(governance);
      expect((await aztecRegistry.getCanonicalAddress()).toString()).toBe(setup.rollup.address.toLowerCase());
      const broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;
      const notification = (await NameNotificationTestContract.deploy(wallet).send({ from: accounts[0] })).contract;
      const accountFactory = await deployOxideAccountFactory(deployL1ContractsValues.l1Client, publicClient);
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
      );
    } catch (err) {
      await stopSetups(setup, sourceSetup);
      throw err;
    }
  }

  teardown(): Promise<void> {
    return stopSetups(this.setup, this.sourceSetup);
  }

  /** Freezes the portal from an account that is not its owner. Only a non-canonical rollup permits this freeze. */
  async freezeAsNonOwner(portal: Portal): Promise<void> {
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
    const { rollup, schema, userFunds, accountIndex } = scenario;
    const sourceRollup = rollup === 'same' ? this.setup : this.sourceSetup;
    const funding: MigrationFixture['funding'] =
      userFunds !== 'covers-fees' ? 'external' : rollup === 'same' ? 'withdrawal' : 'refund';
    logger.info(`Starting ${schema} metadata migration on the ${rollup} rollup with ${funding} funding`);
    const recipient = this.setup.context.accounts[accountIndex];
    const userFundsAmount = USER_FUNDS_AMOUNTS[userFunds];
    const externalFundingAmount = funding === 'external' ? AMOUNT : 0n;
    const source = await new PortalFactory(sourceRollup).deployPortal({
      mintAmount: userFundsAmount + externalFundingAmount,
    });
    const destination = await new PortalFactory(this.setup).deployPortal({
      token: source.token,
      fpcFundingCut: FPC_CUT,
    });
    const { accounts, wallet } = this.setup.context;
    const sourceBroadcaster =
      rollup === 'same' ? (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract : undefined;
    const sourceLayout = await this.deploySourceLayout(scenario, sourceRollup, source);
    const stack = await this.deployDestinationStack(schema, sourceLayout, source, destination);

    const record: UserRecordArg = {
      ...sourceLayout.sourceRecord,
      l2Address: recipient.toString() as Hex,
      rollupVersion: this.rollupVersion,
      publicKey: USER_PUBLIC_KEY.toCoordinates(),
    };
    if (rollup === 'same') {
      // Only the deployment changes, so the account keeps its L2 address and rollup version.
      expect(record.l2Address).toBe(sourceLayout.sourceRecord.l2Address);
      expect(record.rollupVersion).toBe(sourceLayout.sourceRecord.rollupVersion);
    }
    const tag = keccak256(toBytes(`destination-${accountIndex}`));
    const metadata = encodeDestinationMetadata(schema, record, tag);
    expect(await hasUserRecord(this.publicClient, stack.destinationRegistry, sourceLayout.owner)).toBe(
      schema === 'current',
    );
    const expectedStateHash = await readMetadataStateHash(this.publicClient, stack.controller, sourceLayout.owner);
    expect(expectedStateHash).toBe(schema === 'current' ? userRecordStateHash(sourceLayout.sourceRecord) : zeroHash);

    const intent = await this.signMetadataUpdate(sourceLayout, stack, { recipient, metadata, expectedStateHash });
    const operation = await this.buildMetadataOperation({
      source,
      destination,
      sipa: intent.sipa,
      deployArgs: intent.deployArgs,
      intentData: intent.intentData,
      signature: intent.signature,
    });
    return {
      recipient,
      funding,
      userFundsAmount,
      externalFundingAmount,
      sourceRollup,
      source,
      sourceBroadcaster,
      destination,
      record,
      tag,
      metadata,
      ...sourceLayout,
      ...stack,
      ...intent,
      ...operation,
    };
  }

  /** The recipient's SIPA notification and the metadata operation broadcast, in one mutable list of calls. */
  migrationCalls(fixture: MigrationFixture) {
    const { destination, recipient, sharedSecretSalt, intentHash, metadataOperation } = fixture;
    return [
      notifySipaRecipient(destination.contract, recipient, { sharedSecretSalt, resweepable: false, intentHash }),
      broadcastL1Operation(this.broadcaster, metadataOperation),
    ];
  }

  async startRelayer(fixture: MigrationFixture): Promise<RelayerHarness> {
    const { source, sourceRollup, sourceBroadcaster, destination, destinationRegistry, depositSubsidy, executor } =
      fixture;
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
      // A worker for the source deployment settles the withdrawal from the source portal.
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
        // The production profit policy: the source tip and the metadata sweep fee have to cover the relayer's gas.
        allowUnprofitable: false,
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
    // The relayer rebuilds the withdrawal from the burn, so the broadcast gives only the portal and `withdraw`.
    const operation: BroadcastL1Operation = {
      target: source.portal.address,
      payoutToken: EthAddress.fromString(source.token.address),
      calldata: Buffer.from(encodeWithdrawalBroadcast().slice(2), 'hex'),
      condition: L1OperationCondition.messageInOutbox(),
    };
    const { receipt } = await source
      .withdrawOps(recipient, EthAddress.fromString(sipa), userFundsAmount, SOURCE_TIP)
      .submit(recipient, [broadcastL1Operation(sourceBroadcaster, operation), ...calls]);
    return { receipt, operationId: computeL1OperationId(operation, receipt.txHash) };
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
    const calldata = await buildRefundFrozenNotesPortalCalldata(
      {
        portal: source.portal,
        chain: aztecNode,
        signer: source.signer,
        l2Token: source.contract.address,
      },
      {
        executorCall: buildPlainExecutorCall({
          executor: source.plainWithdrawalExecutorAddress,
          recipient: EthAddress.fromString(sipa),
          relayerTip: SOURCE_TIP,
          tipRecipient: executor,
          withdrawalSubsidy: source.withdrawalSubsidyAddress,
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
    );
    return { event, sipa, sweeps: await getSipaSweeps(this.publicClient, sipa) };
  }

  /** The NamePortal notifications for the fixture's owner. */
  nameNotifications(fixture: MigrationFixture) {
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
  async expectedResolution(fixture: MigrationFixture, nonce: number) {
    const { recipient, owner, implementations } = fixture;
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
    );
    return { day, commitment, predicted };
  }

  /** The production layout before the migration: an owner account whose name has a record in the source registry. */
  private async deploySourceLayout(
    scenario: Pick<MigrationScenario, 'schema' | 'accountIndex'>,
    sourceRollup: RollupSetup,
    source: Portal,
  ): Promise<SourceLayout> {
    const { schema, accountIndex } = scenario;
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    const sourceRecipient = sourceRollup.context.accounts[accountIndex];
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
      rollupVersion: BigInt(sourceRollup.context.deployL1ContractsValues.rollupVersion),
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      resolverOperator: DOMAIN_OWNER.address,
    };
    await setUserRecord(l1Client, this.publicClient, sourceRegistry, owner, sourceRecord);
    const sourceOperator: ResolverOperatorArg = {
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      l2Address: sourceRollup.context.accounts[0].toString() as Hex,
      url: RESOLVER_URL,
      oxidePortal: source.portal.address.toChecksumString() as Address,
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
    source: Portal,
    destination: Portal,
  ): Promise<DestinationStack> {
    const { accounts, deployL1ContractsValues } = this.setup.context;
    const { l1Client } = deployL1ContractsValues;
    const { sourceRegistry, sourceRecord, sourceOperator } = sourceLayout;
    const namePortal = await deployNamePortal(
      l1Client,
      this.publicClient,
      this.nameRegistry,
      sourceAztecRegistry(this.sourceSetup),
    );
    const { destinationRegistry, controller } = await this.deployMetadataController(
      schema,
      namePortal,
      source.token.address,
      sourceRegistry,
    );
    const implementations = await deploySIPAImplementations(l1Client, this.publicClient, {
      sipaFactory: this.sipaFactory,
      portal: destination.portal.address.toString() as Address,
      nameRegistry: this.nameRegistry,
    });
    const operator: ResolverOperatorArg = {
      ...sourceOperator,
      l2Address: accounts[0].toString() as Hex,
      oxidePortal: destination.portal.address.toChecksumString() as Address,
    };
    await setResolverOperator(l1Client, this.publicClient, destinationRegistry, operator);
    expect(await readResolverOperator(this.publicClient, destinationRegistry, sourceRecord.resolverOperator)).toEqual(
      operator,
    );
    expect(await readResolverOperator(this.publicClient, sourceRegistry, sourceRecord.resolverOperator)).toEqual(
      schema === 'v2' ? sourceOperator : operator,
    );
    return { namePortal, destinationRegistry, controller, implementations };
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

  /** The owner's side: the metadata-update intent, its SIPA address, and the bootstrap key's ERC-1271 signature. */
  private async signMetadataUpdate(
    sourceLayout: SourceLayout,
    stack: DestinationStack,
    { recipient, metadata, expectedStateHash }: { recipient: AztecAddress; metadata: Hex; expectedStateHash: Hex },
  ): Promise<SignedMetadataUpdate> {
    const { bootstrap, owner } = sourceLayout;
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = bytesToHex((await computeRecipientCommitment(sharedSecretSalt, recipient)).toBuffer());
    const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.fromString(owner));
    const intentData = encodeMetadataUpdateIntentData({
      owner,
      metadataRegistry: stack.destinationRegistry,
      metadata,
      expectedStateHash,
      rollupVersion: this.rollupVersion,
      namePortal: stack.namePortal,
      namePortalRecipient: this.notification.address.toString() as Hex,
      recipientCommitment,
    });
    const intentHash = keccak256(intentData);
    const deployArgs: SipaDeployArgs = {
      implementation: stack.implementations.updateMetadataSIPAImplementation,
      intentHash,
      recoveryCommitment: recoveryCommitment.toString() as Hex,
      rollupVersion: this.rollupVersion,
      resweepable: false,
    };
    const sipa = await predictSIPA(
      this.publicClient,
      this.sipaFactory,
      deployArgs.implementation,
      intentHash,
      deployArgs.recoveryCommitment,
      this.rollupVersion,
      deployArgs.resweepable,
    );
    const signature = await bootstrap.sign({
      hash: oxideAccountPersonalSignDigest({
        chainId: this.chainId,
        account: owner,
        digest: metadataUpdateDigest({ chainId: this.chainId, nameRegistry: this.nameRegistry, sipa, intentData }),
      }),
    });
    return { sharedSecretSalt, recipientCommitment, intentData, intentHash, deployArgs, sipa, signature };
  }

  /** The relayer operation that deploys the SIPA and sweeps it through the deposit subsidy once it holds tokens. */
  private async buildMetadataOperation(args: {
    source: Portal;
    destination: Portal;
    sipa: Address;
    deployArgs: SipaDeployArgs;
    intentData: Hex;
    signature: Hex;
  }): Promise<
    Pick<MigrationFixture, 'depositSubsidy' | 'executor' | 'sweepArgs' | 'metadataOperation' | 'metadataOperationId'>
  > {
    const { source, destination, sipa, deployArgs, intentData, signature } = args;
    const { l1Client } = this.setup.context.deployL1ContractsValues;
    // The destination setup's DepositSubsidy accepts only SIPAs of that setup's SIPAFactory. The metadata SIPA comes
    // from the source SIPAFactory, which the NameRegistry and every controller share.
    const depositSubsidy = await deployDepositSubsidy(
      l1Client,
      EthAddress.fromString(DOMAIN_OWNER.address),
      destination.portal.address,
      this.setup.priceFeed,
      this.sourceSetup.sipaFactory,
    );
    // The deposit subsidy derives the SIPA itself, so it must match the funded one.
    const readSubsidy = (functionName: 'SIPA_FACTORY' | 'PORTAL' | 'ROLLUP_VERSION') =>
      this.publicClient.readContract({
        address: depositSubsidy.toString() as Address,
        abi: DepositSubsidyAbi,
        functionName,
      });
    const [subsidyFactory, subsidyPortal, subsidyRollupVersion] = await Promise.all([
      readSubsidy('SIPA_FACTORY') as Promise<Address>,
      readSubsidy('PORTAL') as Promise<Address>,
      readSubsidy('ROLLUP_VERSION') as Promise<bigint>,
    ]);
    const derivedSipa = await predictSIPA(
      this.publicClient,
      subsidyFactory,
      await readSIPAImplementation(this.publicClient, subsidyFactory, subsidyPortal, SipaIntent.UpdateMetadata),
      deployArgs.intentHash,
      deployArgs.recoveryCommitment,
      subsidyRollupVersion,
      deployArgs.resweepable,
    );
    expect(derivedSipa.toLowerCase()).toBe(sipa.toLowerCase());
    const executor = await deployOperationExecutor(l1Client);
    const sweepArgs: SweepArgs = {
      token: source.token.address,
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
      payoutToken: source.token.address,
      condition: L1OperationCondition.balance(EthAddress.fromString(source.token.address), EthAddress.fromString(sipa)),
    });
    return {
      depositSubsidy,
      executor,
      sweepArgs,
      metadataOperation,
      metadataOperationId: computeL1OperationId(metadataOperation),
    };
  }
}
