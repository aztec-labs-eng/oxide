import { BatchCall } from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import { L1_DIRECT_WRITE_ACCOUNT_INDEX } from '@aztec/end-to-end/fixtures/fixtures.js';
import { getLogger } from '@aztec/end-to-end/fixtures/utils.js';
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { RegistryContract, deployMulticall3 } from '@aztec/ethereum/contracts';
import type { ViemClient } from '@aztec/ethereum/types';
import { SecretValue } from '@aztec/foundation/config';
import { sha256ToField } from '@aztec/foundation/crypto/sha256';
import { EthAddress } from '@aztec/foundation/eth-address';
import { retryUntil } from '@aztec/foundation/retry';
import { RegistryAbi } from '@aztec/l1-artifacts/RegistryAbi';

import {
  ErrorsAbi,
  METADATA_UPDATE_SWEEP_FEE,
  NamePortalAbi,
  OxidePortalAbi,
  OxidePortalContract,
  type ResolverOperatorArg,
  SIPAAbi,
  SIPAFactoryAbi,
  type UserRecordArg,
  buildNameClaimTypedData,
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
  getUserRecord,
  hasUserRecord,
  metadataUpdateDigest,
  oxideAccountPersonalSignDigest,
  predictSIPA,
  readMetadataStateHash,
  readNameOf,
  readResolverOperator,
  readUserAddress,
  resolveWithProof,
  setResolverOperator,
  setUserRecord,
  updateAccountMetadataRegistry,
  updateRegistrationController,
  updateResolver,
} from '@oxide/l1-contracts';
import {
  MetadataV2ControllerAbi,
  MetadataV2ControllerBytecode,
} from '@oxide/l1-contracts/abis/MetadataV2Controller.js';
import { MetadataV2RegistryAbi, MetadataV2RegistryBytecode } from '@oxide/l1-contracts/abis/MetadataV2Registry.js';
import { encodeSipaRecoverERC20, sipaERC20RecoveryDigest } from '@oxide/l1-contracts/sipa_recovery.js';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { NameNotificationTestContract } from '@oxide/noir-contracts.js/NameNotificationTest';
import { buildRefundFrozenNotesPortalCalldata } from '@oxide/oxide-client/atlatl/index.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { getRefundableFrozenNotes } from '@oxide/oxide-client/frozen_notes.js';
import { fetchSipaEvents, findNotifiedSipaSweeps, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  L1OperationConditionKind,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { buildPlainExecutorCall } from '@oxide/oxide-lib/plain_withdrawal.js';
import { computeRecipientCommitment } from '@oxide/oxide-lib/recipient_commitment.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';
import { computeSharedSecretSalt, deriveRecoveryCommitment } from '@oxide/resolver-lib/resolution.js';
import { generateResolutionProof } from '@oxide/resolver-proof';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  bytesToHex,
  concatHex,
  createPublicClient,
  createWalletClient,
  decodeAbiParameters,
  encodeAbiParameters,
  getContract,
  http,
  keccak256,
  parseAbiParameters,
  toBytes,
  toFunctionSelector,
  zeroHash,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { deploy, getL1PrivateKey, getL1RpcUrl, waitForL1 } from './test_utils/l1.js';
import {
  CIRCUIT_RESOLVER_PRIVATE_KEY,
  RESOLVER_OPERATOR_PUBLIC_KEY,
  SECONDS_PER_DAY,
  USER_PUBLIC_KEY,
} from './test_utils/name_resolution.js';
import type { Portal } from './test_utils/portal.js';
import { PortalFactory } from './test_utils/portal_factory.js';
import { RelayerHarness } from './test_utils/relayer_harness.js';
import { RollupSetup } from './test_utils/rollup_setup.js';

const TIMEOUT = 600_000;
const AMOUNT = 2000n * 10n ** 18n;
const REFUND_TIP = 1000n * 10n ** 18n;
const FPC_CUT = 10n ** 17n;
const RESOLVER_URL = 'http://resolver.local.invalid';
const SWEEP_ABI = [...SIPAAbi, ...ErrorsAbi] as const;
interface MigrationScenario {
  schema: 'current' | 'v2';
  funding: 'external' | 'refund';
  sourceDeposit: boolean;
  accountIndex: number;
  checkResolverResponse: boolean;
  forgeNotifications: boolean;
}

const CASES = [
  {
    schema: 'current',
    funding: 'external',
    sourceDeposit: false,
    accountIndex: 1,
    checkResolverResponse: false,
    forgeNotifications: true,
  },
  {
    schema: 'current',
    funding: 'external',
    sourceDeposit: true,
    accountIndex: 2,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'current',
    funding: 'refund',
    sourceDeposit: true,
    accountIndex: 3,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'v2',
    funding: 'external',
    sourceDeposit: false,
    accountIndex: 4,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'v2',
    funding: 'external',
    sourceDeposit: true,
    accountIndex: 5,
    checkResolverResponse: false,
    forgeNotifications: false,
  },
  {
    schema: 'v2',
    funding: 'refund',
    sourceDeposit: true,
    accountIndex: 6,
    checkResolverResponse: true,
    forgeNotifications: false,
  },
] as const satisfies readonly MigrationScenario[];

function encodeV2(record: UserRecordArg, tag: Hex): Hex {
  return encodeAbiParameters(
    parseAbiParameters(
      'uint256, (bytes32 l2Address, uint256 rollupVersion, (uint256 x, uint256 y) publicKey, address resolverOperator), bytes32',
    ),
    [2n, record, tag],
  );
}

describe('e2e_update_metadata_sipa', () => {
  let sourceSetup: RollupSetup;
  let setup: RollupSetup;
  let publicClient: PublicClient;
  let accountFactory: Address;
  let broadcaster: BroadcasterContract;
  let notification: NameNotificationTestContract;
  jest.setTimeout(TIMEOUT);

  beforeAll(async () => {
    // Automine does not prove, so with the default one-epoch proof window the archiver prunes each chain mid-suite.
    sourceSetup = await RollupSetup.create({ numberOfAccounts: 8, setupOptions: { aztecProofSubmissionEpochs: 16 } });
    setup = await RollupSetup.create({
      numberOfAccounts: 8,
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
    await deployMulticall3(setup.context.deployL1ContractsValues.l1Client, getLogger());
    const { accounts, wallet, deployL1ContractsValues } = setup.context;
    publicClient = createPublicClient({
      chain: deployL1ContractsValues.l1Client.chain,
      transport: http(getL1RpcUrl(setup)),
      ccipRead: false,
    });
    // Production has one Aztec Registry. Governance adds the destination rollup to it, so anyone can freeze a source portal.
    const { cheatCodes } = sourceSetup.context;
    const aztecRegistry = new RegistryContract(publicClient as unknown as ViemClient, sourceAztecRegistry());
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
    broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;
    notification = (await NameNotificationTestContract.deploy(wallet).send({ from: accounts[0] })).contract;
    accountFactory = await deployOxideAccountFactory(deployL1ContractsValues.l1Client, publicClient);
  }, TIMEOUT);

  afterAll(async () => {
    try {
      await setup?.teardown();
    } finally {
      await sourceSetup?.teardown();
    }
  });

  function sourceAztecRegistry(): Address {
    return sourceSetup.context.deployL1ContractsValues.l1ContractAddresses.registryAddress.toString() as Address;
  }

  /** Freezes the portal from an account that is not its owner. Only a non-canonical rollup permits this freeze. */
  async function freezeAsNonOwner(portal: Portal): Promise<void> {
    const caller = privateKeyToAccount(generatePrivateKey());
    await sourceSetup.context.cheatCodes.eth.setBalance(caller.address, 10n ** 18n);
    const client = createExtendedL1Client([getL1RpcUrl(sourceSetup)], caller, publicClient.chain);
    await new OxidePortalContract(client as unknown as ViemClient, portal.portal.address).freeze({
      waitForReceipt: true,
    });
    await portal.getFrozenArchiveRoot();
  }

  async function prepareMigration(scenario: MigrationScenario) {
    const { schema, funding, sourceDeposit, accountIndex } = scenario;
    const logger = getLogger();
    logger.info(`Starting ${schema} metadata migration with ${funding} funding (source deposit: ${sourceDeposit})`);
    const { accounts, deployL1ContractsValues } = setup.context;
    const { l1Client } = deployL1ContractsValues;
    const chainId = BigInt(l1Client.chain.id);
    const rollupVersion = BigInt(deployL1ContractsValues.rollupVersion);
    const sourceRollupVersion = BigInt(sourceSetup.context.deployL1ContractsValues.rollupVersion);
    const sourceRecipient = sourceSetup.context.accounts[accountIndex];
    const nameRegistry = sourceSetup.nameRegistry.toString() as Address;
    const sipaFactory = sourceSetup.sipaFactory.toString() as Address;
    const recipient = accounts[accountIndex];
    const bootstrap = privateKeyToAccount(generatePrivateKey());
    const domainOwner = privateKeyToAccount(getL1PrivateKey(L1_DIRECT_WRITE_ACCOUNT_INDEX));
    const relayerKey = getL1PrivateKey(9);
    const relayerAddress = privateKeyToAccount(relayerKey).address;
    const factory = new PortalFactory(setup);
    const sourceDepositAmount = sourceDeposit ? AMOUNT : 0n;
    const externalFundingAmount = funding === 'external' ? AMOUNT : 0n;
    const source = await new PortalFactory(sourceSetup).deployPortal({
      mintAmount: sourceDepositAmount + externalFundingAmount,
    });
    const destination = await factory.deployPortal({
      token: source.token,
      fpcFundingCut: FPC_CUT,
    });
    const { account: owner } = await deployAccount(l1Client, publicClient, accountFactory, bootstrap.address, {
      waitForReceipt: true,
    });
    const sourceRegistry = await deployAccountMetadataRegistry(l1Client, publicClient, nameRegistry);
    const nameHash = keccak256(toBytes(`migration-${schema}-${funding}-${accountIndex}.oxide.eth`));
    const deadline = (await publicClient.getBlock()).timestamp + 3600n;
    const nonce = BigInt(accountIndex);

    await updateAccountMetadataRegistry(l1Client, publicClient, nameRegistry, sourceRegistry);
    await updateRegistrationController(l1Client, publicClient, nameRegistry, domainOwner.address);
    await claimName(l1Client, publicClient, nameRegistry, nameHash, owner, {
      nonce,
      deadline,
      signature: await domainOwner.signTypedData(
        buildNameClaimTypedData({
          chainId,
          nameRegistry,
          nameHash,
          userAddress: owner,
          nonce,
          deadline,
        }),
      ),
    });
    const sourceRecord: UserRecordArg = {
      l2Address: sourceRecipient.toString() as Hex,
      rollupVersion: sourceRollupVersion,
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      resolverOperator: domainOwner.address,
    };
    await setUserRecord(l1Client, publicClient, sourceRegistry, owner, sourceRecord);
    const sourceOperator: ResolverOperatorArg = {
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      l2Address: sourceSetup.context.accounts[0].toString() as Hex,
      url: RESOLVER_URL,
      oxidePortal: source.portal.address.toChecksumString() as Address,
    };
    await setResolverOperator(l1Client, publicClient, sourceRegistry, sourceOperator);
    expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
    expect(await readUserAddress(publicClient, nameRegistry, nameHash)).toBe(owner);

    // The current schema keeps the registry in place, so the migration overwrites the source record.
    const destinationRegistry =
      schema === 'v2'
        ? await deploy(l1Client, MetadataV2RegistryAbi, MetadataV2RegistryBytecode, [nameRegistry])
        : sourceRegistry;
    const namePortal = await deployNamePortal(l1Client, publicClient, nameRegistry, sourceAztecRegistry());
    const controller =
      schema === 'v2'
        ? await deploy(l1Client, MetadataV2ControllerAbi, MetadataV2ControllerBytecode, [
            nameRegistry,
            sipaFactory,
            accountFactory,
            namePortal,
            source.token.address,
            0n,
            0n,
            domainOwner.address,
          ])
        : await deployRegistrationController(
            l1Client,
            publicClient,
            nameRegistry,
            sipaFactory,
            accountFactory,
            namePortal,
            source.token.address,
            0n,
            0n,
            domainOwner.address,
          );
    if (schema === 'v2') {
      await updateAccountMetadataRegistry(l1Client, publicClient, nameRegistry, destinationRegistry);
    }
    await updateRegistrationController(l1Client, publicClient, nameRegistry, controller);
    const implementations = await deploySIPAImplementations(l1Client, publicClient, {
      sipaFactory,
      portal: destination.portal.address.toString() as Address,
      nameRegistry,
    });
    const operator: ResolverOperatorArg = {
      ...sourceOperator,
      l2Address: accounts[0].toString() as Hex,
      oxidePortal: destination.portal.address.toChecksumString() as Address,
    };
    await setResolverOperator(l1Client, publicClient, destinationRegistry, operator);
    expect(await readResolverOperator(publicClient, destinationRegistry, sourceRecord.resolverOperator)).toEqual(
      operator,
    );
    expect(await readResolverOperator(publicClient, sourceRegistry, sourceRecord.resolverOperator)).toEqual(
      schema === 'v2' ? sourceOperator : operator,
    );
    const record: UserRecordArg = {
      ...sourceRecord,
      l2Address: recipient.toString() as Hex,
      rollupVersion,
      publicKey: USER_PUBLIC_KEY.toCoordinates(),
    };
    const tag = keccak256(toBytes(`destination-${accountIndex}`));
    const metadata = schema === 'v2' ? encodeV2(record, tag) : encodeUserRecordMetadata(record);
    expect(await hasUserRecord(publicClient, destinationRegistry, owner)).toBe(schema === 'current');
    const expectedStateHash = await readMetadataStateHash(publicClient, controller, owner);
    expect(expectedStateHash).toBe(schema === 'current' ? keccak256(encodeUserRecordMetadata(sourceRecord)) : zeroHash);
    const sharedSecretSalt = Fr.random();
    const recipientCommitment = bytesToHex((await computeRecipientCommitment(sharedSecretSalt, recipient)).toBuffer());
    const recoveryCommitment = deriveRecoveryCommitment(sharedSecretSalt, EthAddress.fromString(owner));
    const intentData = encodeMetadataUpdateIntentData({
      owner,
      metadataRegistry: destinationRegistry,
      metadata,
      expectedStateHash,
      rollupVersion,
      namePortal,
      namePortalRecipient: notification.address.toString() as Hex,
      recipientCommitment,
    });
    const implementation = implementations.updateMetadataSIPAImplementation;
    const sipa = await predictSIPA(
      publicClient,
      sipaFactory,
      implementation,
      keccak256(intentData),
      recoveryCommitment.toString() as Hex,
      rollupVersion,
      false,
    );
    const signature = await bootstrap.sign({
      hash: oxideAccountPersonalSignDigest({
        chainId,
        account: owner,
        digest: metadataUpdateDigest({ chainId, nameRegistry, sipa, intentData }),
      }),
    });
    const proofs = encodeMetadataUpdateProofs(signature);
    const intentHash = keccak256(intentData);
    const manager = await deployDepositSubsidy(
      l1Client,
      EthAddress.fromString(domainOwner.address),
      destination.portal.address,
      setup.priceFeed,
      sourceSetup.sipaFactory,
    );
    const executor = await deployOperationExecutor(l1Client);
    const metadataOperation: BroadcastL1Operation = buildSipaDeployAndSweepOperation({
      sipa,
      sipaFactory,
      deployArgs: {
        implementation,
        intentHash,
        recoveryCommitment: recoveryCommitment.toString() as Hex,
        rollupVersion,
        resweepable: false,
      },
      sweepArgs: {
        token: source.token.address,
        relayer: executor.toString() as Address,
        intentData,
        proofs,
      },
      depositSubsidy: manager.toString() as Address,
      payoutToken: source.token.address,
      condition: L1OperationCondition.balance(EthAddress.fromString(source.token.address), EthAddress.fromString(sipa)),
    });
    const metadataOperationId = computeL1OperationId(metadataOperation);
    return {
      schema,
      bootstrap,
      funding,
      sourceDeposit,
      accountIndex,
      logger,
      chainId,
      rollupVersion,
      sourceRecipient,
      nameRegistry,
      sipaFactory,
      recipient,
      domainOwner,
      relayerKey,
      relayerAddress,
      sourceDepositAmount,
      externalFundingAmount,
      source,
      destination,
      owner,
      sourceRegistry,
      nameHash,
      sourceRecord,
      destinationRegistry,
      namePortal,
      controller,
      implementations,
      record,
      tag,
      metadata,
      sharedSecretSalt,
      recipientCommitment,
      sipa,
      intentData,
      intentHash,
      proofs,
      recoveryCommitment,
      implementation,
      manager,
      executor,
      metadataOperation,
      metadataOperationId,
    };
  }

  type MigrationFixture = Awaited<ReturnType<typeof prepareMigration>>;

  function startRelayer(fixture: MigrationFixture): Promise<RelayerHarness> {
    const {
      chainId,
      rollupVersion,
      nameRegistry,
      sipaFactory,
      destination,
      destinationRegistry,
      manager,
      executor,
      relayerKey,
      accountIndex,
    } = fixture;
    return RelayerHarness.start({
      rollupSetup: setup,
      tempDirPrefix: 'oxide-metadata-migration-',
      relayerPrivateKey: relayerKey,
      teeSigner: destination.signer,
      deployment: {
        chainId,
        label: 'local',
        portal: destination.portal.address.toString(),
        l2Token: destination.contract.address.toString(),
        rollupVersion,
        nameRegistry,
        accountMetadataRegistry: destinationRegistry,
        sipaFactory,
        broadcaster: broadcaster.address.toString(),
        enclaveUrl: '',
        depositSubsidy: manager.toString(),
        withdrawalSubsidy: destination.withdrawalSubsidyAddress.toString(),
        proverSubsidy: destination.proverSubsidyAddress.toString(),
        plainWithdrawalExecutor: destination.plainWithdrawalExecutorAddress.toString(),
        operationExecutor: executor.toString(),
        fpcFunder: destination.fpcFunderAddress.toString(),
      },
      config: {
        readL1RpcUrl: getL1RpcUrl(setup),
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_METADATA_RELAYER_KEY' },
        workerId: `migration-${accountIndex}`,
        leaseTtlMs: 30_000,
        l1OperationsPollIntervalMs: 1000,
        disableSubmission: false,
        allowUnprofitable: true,
        l1OperationsSubmission: { retryBackoffMs: 0, maxRetries: 10 },
      },
    });
  }

  it(
    'rolls back an underfunded metadata sweep and lets the owner recover the funds',
    async () => {
      const fixture = await prepareMigration({
        schema: 'current',
        funding: 'external',
        sourceDeposit: false,
        accountIndex: 7,
        checkResolverResponse: false,
        forgeNotifications: false,
      });
      const {
        logger,
        chainId,
        bootstrap,
        source,
        destination,
        owner,
        sipaFactory,
        sourceRegistry,
        destinationRegistry,
        namePortal,
        sourceRecord,
        sipa,
        intentData,
        intentHash,
        proofs,
        recipientCommitment,
        recoveryCommitment,
        rollupVersion,
        implementation,
        executor,
        metadataOperation,
        metadataOperationId,
        recipient,
        sharedSecretSalt,
      } = fixture;
      const { wallet } = setup.context;
      const { l1Client } = setup.context.deployL1ContractsValues;
      const sweepArgs = [source.token.address, executor.toString() as Address, intentData, proofs] as const;

      await freezeAsNonOwner(source);
      // The sweep fee is the whole balance, so the sweep reverts after the metadata write and the name notification.
      await waitForL1(l1Client, await source.token.write.transfer([sipa, METADATA_UPDATE_SWEEP_FEE]));
      await waitForL1(
        l1Client,
        await l1Client.writeContract({
          address: sipaFactory,
          abi: SIPAFactoryAbi,
          functionName: 'deploySIPA',
          args: [implementation, intentHash, recoveryCommitment.toString() as Hex, rollupVersion, false],
        }),
      );
      await expect(
        publicClient.simulateContract({
          account: l1Client.account,
          address: sipa,
          abi: SWEEP_ABI,
          functionName: 'sweep',
          args: sweepArgs,
        }),
      ).rejects.toThrow(/SIPA__SweepBelowDepositFee/);

      logger.info('Sending the underfunded sweep on L1');
      const gas = 5_000_000n;
      const sweepReceipt = await publicClient.waitForTransactionReceipt({
        hash: await l1Client.writeContract({
          address: sipa,
          abi: SWEEP_ABI,
          functionName: 'sweep',
          args: sweepArgs,
          gas,
        }),
      });
      expect(sweepReceipt.status).toBe('reverted');
      expect(sweepReceipt.gasUsed).toBeLessThan(gas);

      const deposits = getContract({
        address: destination.portal.address.toString() as Address,
        abi: OxidePortalAbi,
        client: publicClient,
      });
      const expectNoMigration = async () => {
        expect(await source.token.read.balanceOf([sipa])).toBe(METADATA_UPDATE_SWEEP_FEE);
        expect(await publicClient.readContract({ address: sipa, abi: SIPAAbi, functionName: 'swept' })).toBe(false);
        expect(destinationRegistry).toBe(sourceRegistry);
        expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
        expect(
          await getContract({ address: namePortal, abi: NamePortalAbi, client: publicClient }).getEvents.NameNotified(
            { user: owner },
            { fromBlock: 0n },
          ),
        ).toHaveLength(0);
        expect(await deposits.getEvents.Deposit({ recipientCommitment }, { fromBlock: 0n })).toHaveLength(0);
      };
      await expectNoMigration();

      let relayer: RelayerHarness | undefined;
      try {
        relayer = await startRelayer(fixture);
        const running = relayer;
        logger.info('Broadcasting the underfunded migration');
        await new BatchCall(wallet, [
          notifySipaRecipient(destination.contract, recipient, {
            sharedSecretSalt,
            resweepable: false,
            intentHash,
          }),
          broadcastL1Operation(broadcaster, metadataOperation),
        ]).send({ from: recipient });
        const dropped = await retryUntil(
          async () => {
            running.assertHealthy();
            const operation = await running.store.getPendingL1Operation(metadataOperationId);
            if (operation?.status === 'executed' || operation?.status === 'blocked') {
              throw new Error(`Underfunded metadata operation reached ${operation.status}`);
            }
            return operation?.status === 'dropped' ? operation : undefined;
          },
          'underfunded metadata operation drop',
          180,
          1,
        );
        expect(dropped.lastReason).toBe('simulation_reverted');
      } finally {
        await relayer?.stop();
      }
      await expectNoMigration();

      logger.info('Recovering the SIPA funds with the owner signature');
      const target = privateKeyToAccount(generatePrivateKey()).address;
      const nonce = bytesToHex(Fr.random().toBuffer());
      const digest = sipaERC20RecoveryDigest(sipa, chainId, target, source.token.address, nonce);
      const signature = await bootstrap.sign({
        hash: oxideAccountPersonalSignDigest({ chainId, account: owner, digest }),
      });
      await waitForL1(
        l1Client,
        await l1Client.sendTransaction({
          to: sipa,
          data: encodeSipaRecoverERC20({
            sharedSecretSalt: sharedSecretSalt.toString() as Hex,
            account: owner,
            signature,
            target,
            token: source.token.address,
            nonce,
          }),
        }),
      );
      expect(await source.token.read.balanceOf([target])).toBe(METADATA_UPDATE_SWEEP_FEE);
      expect(await source.token.read.balanceOf([sipa])).toBe(0n);
      const recovered = await getContract({ address: sipa, abi: SIPAAbi, client: publicClient }).getEvents.Recovered(
        { token: source.token.address, target },
        { fromBlock: 0n },
      );
      expect(recovered).toHaveLength(1);
      expect(recovered[0].args.amount).toBe(METADATA_UPDATE_SWEEP_FEE);
      expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
    },
    TIMEOUT,
  );

  it.each(CASES)('migrates $schema / $funding / source deposit=$sourceDeposit', async scenario => {
    const fixture = await prepareMigration(scenario);
    const {
      schema,
      funding,
      sourceDeposit,
      accountIndex,
      logger,
      rollupVersion,
      sourceRecipient,
      nameRegistry,
      sipaFactory,
      recipient,
      domainOwner,
      relayerAddress,
      sourceDepositAmount,
      externalFundingAmount,
      source,
      destination,
      owner,
      sourceRegistry,
      nameHash,
      sourceRecord,
      destinationRegistry,
      namePortal,
      controller,
      implementations,
      record,
      tag,
      metadata,
      sharedSecretSalt,
      recipientCommitment,
      sipa,
      intentHash,
      executor,
      metadataOperation,
      metadataOperationId,
    } = fixture;
    const { accounts, wallet } = setup.context;
    const { l1Client } = setup.context.deployL1ContractsValues;
    const calls = [
      notifySipaRecipient(destination.contract, recipient, {
        sharedSecretSalt,
        resweepable: false,
        intentHash,
      }),
      broadcastL1Operation(broadcaster, metadataOperation),
    ];
    let refundOperationId: Hex | undefined;
    const balanceBefore = await source.token.read.balanceOf([domainOwner.address]);
    const relayerBalanceBefore = await source.token.read.balanceOf([relayerAddress]);
    expect(await source.token.read.balanceOf([sipa])).toBe(0n);

    if (sourceDeposit) {
      const depositSecret = Fr.random();
      const sender = sourceSetup.context.accounts[0];
      const deposit = await source.deposit(sender, AMOUNT, depositSecret);
      await sourceSetup.makeInboxMessageConsumable(deposit.event!.messageKey);
      await source.storeDeposit(sender, AMOUNT, depositSecret, deposit.event!.leafIndex);
      const materialized = await source.transfer(sender, sourceRecipient, AMOUNT);
      await sourceSetup.waitForReceiptProven(materialized);
    }
    expect(await source.getPrivateBalance(sourceRecipient)).toBe(sourceDepositAmount);
    expect(await source.getPortalBalance()).toBe(sourceDepositAmount);
    await freezeAsNonOwner(source);

    if (funding === 'refund') {
      const notesToRefund = await getRefundableFrozenNotes(
        source.portal,
        source.contract,
        sourceSetup.context.aztecNode,
        sourceRecipient,
        source.resolveSpendMetadata,
      );
      expect(notesToRefund).toHaveLength(1);
      expect(notesToRefund[0].amount.toBigInt()).toBe(AMOUNT);
      const calldata = await buildRefundFrozenNotesPortalCalldata(
        {
          portal: source.portal,
          chain: sourceSetup.context.aztecNode,
          signer: source.signer,
          l2Token: source.contract.address,
        },
        {
          executorCall: buildPlainExecutorCall({
            executor: source.plainWithdrawalExecutorAddress,
            recipient: EthAddress.fromString(sipa),
            relayerTip: REFUND_TIP,
            tipRecipient: executor,
            withdrawalSubsidy: source.withdrawalSubsidyAddress,
          }),
          notesToRefund,
          owner: sourceSetup.passkeyAccount(sourceRecipient),
          resolveSpendMetadata: source.resolveSpendMetadata,
        },
      );
      const refundOperation: BroadcastL1Operation = {
        target: source.portal.address,
        payoutToken: EthAddress.fromString(source.token.address),
        calldata: Buffer.from(calldata.slice(2), 'hex'),
        condition: L1OperationCondition.immediate(),
      };
      calls.unshift(broadcastL1Operation(broadcaster, refundOperation));
      refundOperationId = computeL1OperationId(refundOperation);
      expect(await source.token.read.balanceOf([sipa])).toBe(0n);
    } else {
      await waitForL1(l1Client, await source.token.write.transfer([sipa, externalFundingAmount]));
    }

    const sourceBlockAtFreeze = await sourceSetup.context.aztecNode.getBlockNumber();

    const forgedSalt = Fr.random();
    const forgedIntentHash = bytesToHex(Fr.random().toBuffer());
    let relayer: RelayerHarness | undefined;
    try {
      relayer = await startRelayer(fixture);
      const running = relayer;
      const awaitExecuted = (operationId: Hex, label: string) =>
        retryUntil(
          async () => {
            running.assertHealthy();
            const operation = await running.store.getPendingL1Operation(operationId);
            if (operation?.status === 'dropped' || operation?.status === 'blocked') {
              throw new Error(`${label} reached ${operation.status}: ${JSON.stringify(operation.lastReason)}`);
            }
            return operation?.status === 'executed' ? operation : undefined;
          },
          `${label} execution`,
          180,
          1,
        );
      if (scenario.forgeNotifications) {
        logger.info('Sending forged SIPA notifications to the recipient');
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
      logger.info('Broadcasting migration intent');
      const { receipt } = await new BatchCall(wallet, calls).send({ from: recipient });
      // The metadata operation waits for the refund to fund the SIPA, so a dropped refund fails here first.
      if (refundOperationId) {
        const operation = await awaitExecuted(refundOperationId, 'Refund operation');
        expect(operation.l2TxHash).toBe(receipt.txHash.toString());
        expect(await source.getPortalBalance()).toBe(0n);
      }
      const migrationOperation = await awaitExecuted(metadataOperationId, 'Metadata operation');
      expect(migrationOperation.l2TxHash).toBe(receipt.txHash.toString());
      expect(migrationOperation.condition.kind).toBe(L1OperationConditionKind.Balance);
      expect(migrationOperation.condition.token.toString().toLowerCase()).toBe(source.token.address.toLowerCase());
      expect(migrationOperation.condition.recipient.toString().toLowerCase()).toBe(sipa.toLowerCase());
      const deposits = getContract({
        address: destination.portal.address.toString() as Address,
        abi: OxidePortalAbi,
        client: publicClient,
      });
      const deposit = await retryUntil(
        async () => {
          running.assertHealthy();
          const logs = await deposits.getEvents.Deposit({ recipientCommitment }, { fromBlock: 0n });
          return logs.length === 1 ? logs[0] : undefined;
        },
        'destination metadata sweep and deposit',
        180,
        1,
      );
      logger.info('Migration settled on L1');
      const amount = AMOUNT - (funding === 'refund' ? REFUND_TIP : 0n) - METADATA_UPDATE_SWEEP_FEE - FPC_CUT;
      expect(deposit.args.amount).toBe(amount);
      expect(await getUserRecord(publicClient, destinationRegistry, owner)).toEqual(record);
      if (schema === 'v2') {
        expect(await getUserRecord(publicClient, sourceRegistry, owner)).toEqual(sourceRecord);
      } else {
        expect(destinationRegistry).toBe(sourceRegistry);
      }
      expect(await readNameOf(publicClient, nameRegistry, owner)).toBe(nameHash);
      expect(await readUserAddress(publicClient, nameRegistry, nameHash)).toBe(owner);
      expect(await readMetadataStateHash(publicClient, controller, owner)).toBe(keccak256(metadata));
      if (schema === 'v2') {
        expect(
          await publicClient.readContract({
            address: destinationRegistry,
            abi: MetadataV2RegistryAbi,
            functionName: 'migrationTags',
            args: [owner],
          }),
        ).toBe(tag);
      }
      expect(await source.token.read.balanceOf([sipa])).toBe(0n);
      expect(await source.token.read.balanceOf([domainOwner.address])).toBe(
        balanceBefore - sourceDepositAmount - externalFundingAmount,
      );
      expect(await source.token.read.balanceOf([relayerAddress])).toBe(
        relayerBalanceBefore + METADATA_UPDATE_SWEEP_FEE + (funding === 'refund' ? REFUND_TIP : 0n),
      );
      expect(await destination.getPortalBalance()).toBe(amount);
      expect(await source.token.read.balanceOf([destination.fpcFunderAddress.toString()])).toBe(FPC_CUT);
      const transfers = await source.token.getEvents.Transfer({ to: sipa }, { fromBlock: 0n });
      expect(transfers).toHaveLength(1);
      expect(transfers[0].args.from?.toLowerCase()).toBe(
        (funding === 'refund' ? source.plainWithdrawalExecutorAddress.toString() : domainOwner.address).toLowerCase(),
      );
      expect(transfers[0].args.value).toBe(AMOUNT - (funding === 'refund' ? REFUND_TIP : 0n));
      if (funding === 'external') {
        expect(await source.getPortalBalance()).toBe(sourceDepositAmount);
        expect(await source.getPrivateBalance(sourceRecipient)).toBe(sourceDepositAmount);
      }
      const notifications = await getContract({
        address: namePortal,
        abi: NamePortalAbi,
        client: publicClient,
      }).getEvents.NameNotified({ user: owner }, { fromBlock: 0n });
      expect(notifications).toHaveLength(1);
      const notified = notifications[0];
      expect(notified.transactionHash).toBe(deposit.transactionHash);
      expect(notified.args.nameHash).toBe(nameHash);
      expect(notified.args.l2Recipient).toBe(notification.address.toString());
      expect(notified.args.rollupVersion).toBe(rollupVersion);
      await setup.makeInboxMessageConsumable(Fr.fromString(deposit.args.key!), Fr.fromString(notified.args.key!));
      const contentHash = sha256ToField([
        Buffer.from(
          toBytes(
            concatHex([
              toFunctionSelector('name_ownership_verified(address,bytes32)'),
              encodeAbiParameters(parseAbiParameters('address,bytes32'), [owner, nameHash]),
            ]),
          ),
        ),
      ]);
      const consume = () =>
        notification.methods.consume(contentHash, EthAddress.fromString(namePortal), notified.args.index!);
      logger.info('Consuming the name notification');
      await consume().send({ from: recipient });
      await expect(consume().simulate({ from: recipient })).rejects.toThrow(/L1-to-L2 message is already nullified/);
      logger.info('Finding the destination deposit from the SIPA notification');
      const events = await fetchSipaEvents(wallet, destination.contract.address, recipient);
      const sweeps = await findNotifiedSipaSweeps(publicClient, events, {
        sipaFactory,
        implementation: implementations.updateMetadataSIPAImplementation,
        owner,
        rollupVersion,
      });
      expect(events).toHaveLength(scenario.forgeNotifications ? 3 : 1);
      expect(sweeps).toHaveLength(1);
      const [sweep] = sweeps;
      expect(sweep.sipa).toBe(sipa);
      expect(sweep.index).toBe(deposit.args.index);
      expect(sweep.amount).toBe(amount);
      expect(sweep.event.sharedSecretSalt.equals(sharedSecretSalt)).toBe(true);
      expect(sweep.event.intentHash).toBe(intentHash);
      expect(sweep.event.resweepable).toBe(false);
      if (scenario.forgeNotifications) {
        await expect(destination.storeDeposit(recipient, amount, forgedSalt, deposit.args.index!)).rejects.toThrow(
          /No L1 to L2 message found/,
        );
      }
      await destination.storeDeposit(recipient, sweep.amount, sweep.event.sharedSecretSalt, sweep.index);
      logger.info('Spending the destination deposit');
      await destination.transfer(recipient, accounts[0], 1n);
      expect(await destination.getPrivateBalance(recipient)).toBe(amount - 1n);
      expect(await destination.getPrivateBalance(accounts[0])).toBe(1n);
      expect(await sourceSetup.context.aztecNode.getBlockNumber()).toBe(sourceBlockAtFreeze);
      running.assertHealthy();
    } finally {
      await relayer?.stop();
    }

    if (!scenario.checkResolverResponse) {
      return;
    }
    logger.info('Generating and verifying the destination resolver response');
    const { verifier } = await deployResolverVerifierAndZkTranscriptLib(l1Client, publicClient);
    const resolver = await deploySIPAResolver(l1Client, publicClient, nameRegistry, sipaFactory, verifier);
    await updateResolver(l1Client, publicClient, nameRegistry, resolver);
    const day = Number((await publicClient.getBlock()).timestamp / SECONDS_PER_DAY);
    const salt = computeSharedSecretSalt(USER_PUBLIC_KEY, CIRCUIT_RESOLVER_PRIVATE_KEY, day, accountIndex);
    const commitment = bytesToHex((await computeRecipientCommitment(salt, recipient)).toBuffer());
    const predicted = await predictSIPA(
      publicClient,
      sipaFactory,
      implementations.depositSIPAImplementation,
      keccak256(encodeDepositIntentData(commitment)),
      deriveRecoveryCommitment(salt, EthAddress.fromString(owner)).toString() as Hex,
      rollupVersion,
      true,
    );
    const proof = await generateResolutionProof({
      day,
      nonce: accountIndex,
      userPublicKey: USER_PUBLIC_KEY,
      resolverPublicKey: RESOLVER_OPERATOR_PUBLIC_KEY,
      userL2Address: recipient,
      resolverPrivateKey: CIRCUIT_RESOLVER_PRIVATE_KEY,
    });
    expect(proof.publicInputs[0]).toBe(commitment);
    expect(proof.publicInputs[6]).toBe(record.l2Address);
    const response = encodeAbiParameters(parseAbiParameters('bytes,bytes32[],address'), [
      bytesToHex(proof.proof),
      proof.publicInputs,
      predicted,
    ]);
    const resolved = await resolveWithProof(
      publicClient,
      resolver,
      response,
      encodeAbiParameters(parseAbiParameters('bytes32'), [nameHash]),
    );
    expect(decodeAbiParameters(parseAbiParameters('address'), resolved)[0]).toBe(predicted);
  });
});
