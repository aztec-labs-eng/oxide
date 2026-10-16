// A passkey rotation: passkey A signs a UserOp SIPA that adds passkey B, a withdrawal from the old L2 address funds it,
// and the new L2 address gets the deposit. After a freeze, B alone refunds the new address's note.
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type PasskeyTestAccountData,
  StubPasskeySigner,
  getPasskeyTestAccountData,
} from '@oxide/deploy-lib/passkey_test_account/index.js';
import {
  CANONICAL_ENTRY_POINT_V08,
  NamePortalAbi,
  NameRegistryAbi,
  OxidePortalAbi,
  USER_OP_SWEEP_FEE,
  type UserRecordArg,
  buildR1InstallUserOp,
  deployNamePortal,
  deployOperationExecutor,
  deployOxideAccountFactory,
  deploySIPAImplementations,
  getAccountData,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  getUserRecord,
  handleOps,
  setUserRecord,
  signK1UserOpHash,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import {
  type RotationIntent,
  buildRotationIntent,
  buildRotationSweep,
  walletKeySlot,
} from '@oxide/oxide-client/passkey_rotation.js';
import { fetchSipaEvents, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, createPublicClient, getContract, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { deployTestForwardingTable } from './test_utils/deposit/forwarding_table.js';
import {
  CREDENTIAL_ID,
  ENCRYPTED_WALLET_KEY,
  ROTATION_GAS_LIMITS,
  deployNamedAccount,
} from './test_utils/deposit/identity_sweeps.js';
import { deployCanonicalEntryPoint } from './test_utils/l1/entry_point.js';
import { FLOOR_CLEARING_ETH_USD, setEthUsdPrice } from './test_utils/l1/gas.js';
import { getL1PrivateKey, getL1RpcUrl } from './test_utils/l1/l1.js';
import { passkeySignature } from './test_utils/l1/smart_account.js';
import { DOMAIN_OWNER, waitForOperation, waitForOperationStatus } from './test_utils/migration/metadata_migration.js';
import type { Portal } from './test_utils/portal/portal.js';
import { PortalFactory } from './test_utils/portal/portal_factory.js';
import { RelayerHarness, relayerDeploymentFor } from './test_utils/relayer_harness.js';
import { RESOLVER_OPERATOR_PUBLIC_KEY } from './test_utils/resolver/name_resolution.js';
import { RollupSetup } from './test_utils/rollup/rollup_setup.js';
import { privateR1KeyToPublicKey } from './utils.js';

const TIMEOUT = 900_000;
const AMOUNT = 2000n * 10n ** 18n;
const WITHDRAWAL_TIP = 10n * 10n ** 18n;
const DEPOSITED = AMOUNT - WITHDRAWAL_TIP - USER_OP_SWEEP_FEE;
const RELAYER_KEY = getL1PrivateKey(9);
const RELAYER_ADDRESS = privateKeyToAccount(RELAYER_KEY).address;
const logger = getLogger();

describe('e2e_passkey_rotation', () => {
  jest.setTimeout(TIMEOUT);

  let passkeyA: StubPasskeySigner;
  let passkeyB: StubPasskeySigner;
  let setup: RollupSetup;
  let publicClient: PublicClient;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  /** Commits the passkey set {A}. */
  let oldAccount: PasskeyTestAccountData;
  /** Commits the passkey set {A, B}, with B as its first signer. */
  let newAccount: PasskeyTestAccountData;
  let owner: Address;
  let accountMetadataRegistry: Address;
  let namePortal: Address;
  let forwardingTable: Address;
  let userOpImplementation: Address;
  let executor: EthAddress;
  let record: UserRecordArg;

  beforeAll(async () => {
    // A passkey test account's first signer is its own passkey.
    oldAccount = await getPasskeyTestAccountData(Fr.random(), Fr.random());
    passkeyA = oldAccount.signers[0];
    newAccount = await getPasskeyTestAccountData(Fr.random(), Fr.random(), [passkeyA]);
    passkeyB = newAccount.signers[0];
    expect(newAccount.passkeySet).not.toEqual(oldAccount.passkeySet);

    setup = await RollupSetup.create({ accounts: { passkey: [oldAccount, newAccount] } });
    const { l1Client, rollupVersion, l1ContractAddresses } = setup.context.deployL1ContractsValues;
    const { wallet, accounts } = setup.context;
    publicClient = createPublicClient({
      chain: l1Client.chain,
      transport: http(getL1RpcUrl(setup)),
      ccipRead: false,
    });
    const nameRegistry = setup.nameRegistry.toString() as Address;
    const sipaFactory = setup.sipaFactory.toString() as Address;

    const portalFactory = new PortalFactory(setup);
    portal = await portalFactory.deployPortal({ mintAmount: AMOUNT });
    broadcaster = (await BroadcasterContract.deploy(wallet).send({ from: accounts[0] })).contract;

    logger.info('Deploying the SIPA implementations and the forwarding table');
    await deployCanonicalEntryPoint(l1Client, publicClient);
    forwardingTable = await deployTestForwardingTable(l1Client, publicClient, {
      rollupVersion: BigInt(rollupVersion),
      rows: [{ token: portal.token.address, portal: portal.portal.address.toString() as Address }],
    });
    ({ userOpSIPAImplementation: userOpImplementation } = await deploySIPAImplementations(l1Client, publicClient, {
      sipaFactory,
      forwardingTable,
      nameRegistry,
    }));
    executor = await deployOperationExecutor(l1Client);
    namePortal = await deployNamePortal(
      l1Client,
      publicClient,
      nameRegistry,
      l1ContractAddresses.registryAddress.toString() as Address,
    );

    accountMetadataRegistry = await publicClient.readContract({
      address: nameRegistry,
      abi: NameRegistryAbi,
      functionName: 'accountMetadataRegistry',
    });
    // The suite's L1 account stands in for the registration controller.
    expect(DOMAIN_OWNER.address).toBe(l1Client.account.address);

    logger.info('Funding the old L2 address');
    await portal.depositAndStore(oldAccount.address, AMOUNT);
    expect(await portal.getPrivateBalance(oldAccount.address)).toBe(AMOUNT);
  }, TIMEOUT);

  afterAll(async () => {
    await setup?.teardown();
  });

  it('adds a passkey with a UserOp SIPA, and the new passkey refunds the new address', async () => {
    logger.info('1. Creating the L1 account with passkey A');
    await createAccountWithPasskeyA();

    logger.info('2. Building the rotation intent');
    const rotation = await buildIntent();

    logger.info('3. Signing it with passkey A');
    const operation = signWithPasskeyA(rotation);

    logger.info('4. Withdrawing the old address to the UserOp SIPA');
    const balancesBefore = await readL1Balances();
    await withdrawToUserOpSipa(rotation, operation);

    logger.info('5. Checking the rotation and the deposit on L1');
    const deposit = await expectRotatedAndDeposited(rotation, balancesBefore);

    logger.info('6. Claiming on L2');
    await claimOnL2(rotation, deposit);

    logger.info('7. Refunding with passkey B');
    await refundWithPasskeyB();
  });

  /** Deploys `owner` with passkey A, claims a name and points its record to the old address. */
  async function createAccountWithPasskeyA(): Promise<void> {
    const { l1Client, rollupVersion } = setup.context.deployL1ContractsValues;
    const accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
    const named = await deployNamedAccount(l1Client, publicClient, {
      contracts: {
        nameRegistry: setup.nameRegistry.toString() as Address,
        accountMetadataRegistry,
        sipaFactory: setup.sipaFactory.toString() as Address,
        accountFactory,
      },
      domainOwner: DOMAIN_OWNER,
      nonce: 0n,
      name: 'rotation.oxide.eth',
    });
    owner = named.owner;
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner);
    const install = buildR1InstallUserOp(
      owner,
      nonce,
      privateR1KeyToPublicKey(passkeyA.privateScalar),
      '0x', // metadata
    );
    const installHash = await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, install);
    install.signature = await signK1UserOpHash(named.bootstrap, installHash);
    await handleOps(l1Client, publicClient, CANONICAL_ENTRY_POINT_V08, [install], l1Client.account.address, {
      waitForReceipt: true,
    });
    expect(await getAuthKeys(publicClient, owner)).toHaveLength(1);

    record = {
      l2Address: oldAccount.address.toString() as Hex,
      rollupVersion: BigInt(rollupVersion),
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      resolverOperator: l1Client.account.address,
    };
    await setUserRecord(l1Client, publicClient, accountMetadataRegistry, owner, record);
  }

  /** One user operation adds passkey B, stores the encrypted wallet key, and points the record to the new address. */
  function buildIntent(): Promise<RotationIntent> {
    return buildRotationIntent(publicClient, {
      sipaFactory: setup.sipaFactory.toString() as Address,
      implementation: userOpImplementation,
      forwardingTable,
      metadataRegistry: accountMetadataRegistry,
      namePortal,
      rollupVersion: BigInt(setup.context.deployL1ContractsValues.rollupVersion),
      owner,
      record,
      recipient: newAccount.address,
      add: [
        {
          passkey: privateR1KeyToPublicKey(passkeyB.privateScalar),
          credentialId: CREDENTIAL_ID,
          encryptedWalletKey: ENCRYPTED_WALLET_KEY,
        },
      ],
      remove: [],
      gasLimits: ROTATION_GAS_LIMITS,
    });
  }

  /** The broadcast operation that deploys and sweeps the rotation's SIPA with passkey A's signature. */
  function signWithPasskeyA(rotation: RotationIntent): BroadcastL1Operation {
    const token = portal.token.address;
    return buildRotationSweep(rotation, passkeySignature(passkeyA.privateScalar, rotation.userOpHash), {
      sipaFactory: setup.sipaFactory.toString() as Address,
      token,
      operationExecutor: executor.toString() as Address,
      depositSubsidy: portal.depositSubsidyAddress.toString() as Address,
      condition: L1OperationCondition.balance(EthAddress.fromString(token), EthAddress.fromString(rotation.sipa)),
    });
  }

  async function readL1Balances() {
    const [relayer, ownerEth] = await Promise.all([
      portal.token.read.balanceOf([RELAYER_ADDRESS]),
      publicClient.getBalance({ address: owner }),
    ]);
    return { relayer, ownerEth };
  }

  /** Withdraws the old address to the rotation's SIPA with its notification and sweep, and waits for the relayer. */
  async function withdrawToUserOpSipa(rotation: RotationIntent, operation: BroadcastL1Operation): Promise<void> {
    // The withdrawal tip and the sweep fee clear the relayer's floor at this price.
    await setEthUsdPrice(setup, FLOOR_CLEARING_ETH_USD);
    const relayer = await RelayerHarness.start({
      rollupSetup: setup,
      tempDirPrefix: 'oxide-passkey-rotation-',
      relayerPrivateKey: RELAYER_KEY,
      teeSigner: portal.signer,
      deployment: relayerDeploymentFor(portal, setup, {
        accountMetadataRegistry,
        broadcaster: broadcaster.address.toString(),
        depositSubsidy: portal.depositSubsidyAddress.toString(),
        operationExecutor: executor.toString(),
      }),
      config: {
        readL1RpcUrl: getL1RpcUrl(setup),
        flashbotsBlockRange: DEFAULT_FLASHBOTS_BLOCK_RANGE,
        modes: ['l1-operations'],
        signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_ROTATION_RELAYER_KEY' },
        l1OperationsPollIntervalMs: 1000,
        disableSubmission: false,
        allowUnprofitable: false,
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
    try {
      const { receipt, withdrawals } = await portal
        .withdrawOps(
          oldAccount.address,
          EthAddress.fromString(rotation.sipa),
          AMOUNT,
          WITHDRAWAL_TIP,
          0n, // proverTip
          broadcaster,
        )
        .submit(oldAccount.address, [
          notifySipaRecipient(portal.contract, newAccount.address, {
            sharedSecretSalt: rotation.sharedSecretSalt,
            resweepable: false,
            intentHash: rotation.deployArgs.intentHash,
          }),
          broadcastL1Operation(broadcaster, operation),
        ]);
      const withdrawalId = withdrawals[0].finalizationRequest!.operationId;
      await waitForOperation(relayer, withdrawalId, 'Withdrawal operation');
      await setup.waitForReceiptProven(receipt);
      await waitForOperationStatus(relayer, withdrawalId, 'Withdrawal operation', 'executed');
      const rotationId = computeL1OperationId(operation);
      const executed = await waitForOperationStatus(relayer, rotationId, 'Rotation operation', 'executed');
      expect(executed.l2TxHash).toBe(receipt.txHash.toString());
      relayer.assertHealthy();
    } finally {
      await relayer.stop();
    }
  }

  /** Checks the rotated account and record, the name notification, the deposit and the tips. Returns the deposit. */
  async function expectRotatedAndDeposited(
    rotation: RotationIntent,
    balancesBefore: Awaited<ReturnType<typeof readL1Balances>>,
  ) {
    const notificationTx = await expectRotated(rotation.newRecord, rotation.intent.nonce, balancesBefore.ownerEth);
    const deposit = await expectDeposited(rotation.intent.recipientCommitment);
    expect(deposit.transactionHash).toBe(notificationTx);
    expect(await portal.token.read.balanceOf([rotation.sipa])).toBe(0n);
    expect(await portal.token.read.balanceOf([RELAYER_ADDRESS])).toBe(
      balancesBefore.relayer + WITHDRAWAL_TIP + USER_OP_SWEEP_FEE,
    );
    return deposit;
  }

  async function expectRotated(newRecord: UserRecordArg, nonce: bigint, ownerEthBefore: bigint): Promise<Hex> {
    const authKeys = await getAuthKeys(publicClient, owner);
    expect(authKeys.map(({ key }) => key)).toEqual([
      privateR1KeyToPublicKey(passkeyA.privateScalar),
      privateR1KeyToPublicKey(passkeyB.privateScalar),
    ]);
    expect(await getAccountData(publicClient, owner, walletKeySlot(CREDENTIAL_ID))).toBe(ENCRYPTED_WALLET_KEY);
    expect(await getUserRecord(publicClient, accountMetadataRegistry, owner)).toEqual(newRecord);
    expect(await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner)).toBe(nonce + 1n);
    // The account paid no gas for its operation.
    expect(await publicClient.getBalance({ address: owner })).toBe(ownerEthBefore);
    const notified = await getContract({
      address: namePortal,
      abi: NamePortalAbi,
      client: publicClient,
    }).getEvents.NameNotified({ user: owner }, { fromBlock: 0n });
    expect(notified).toHaveLength(1);
    expect(notified[0].args.l2Recipient).toBe(newAccount.address.toString());
    return notified[0].transactionHash;
  }

  async function expectDeposited(recipientCommitment: Hex) {
    const deposits = await getContract({
      address: portal.portal.address.toString() as Address,
      abi: OxidePortalAbi,
      client: publicClient,
    }).getEvents.Deposit({ recipientCommitment }, { fromBlock: 0n });
    expect(deposits).toHaveLength(1);
    expect(deposits[0].args.amount).toBe(DEPOSITED);
    return deposits[0];
  }

  /** The new address finds the deposit through the SIPA notification, claims it and spends it to itself. */
  async function claimOnL2(
    rotation: RotationIntent,
    deposit: Awaited<ReturnType<typeof expectDeposited>>,
  ): Promise<void> {
    const [event] = await fetchSipaEvents(setup.context.wallet, portal.contract.address, newAccount.address);
    expect(event.sharedSecretSalt.equals(rotation.sharedSecretSalt)).toBe(true);
    expect(event.intentHash).toBe(rotation.deployArgs.intentHash);
    await setup.makeInboxMessageConsumable(Fr.fromString(deposit.args.key!));
    await portal.storeDeposit(newAccount.address, DEPOSITED, event.sharedSecretSalt, deposit.args.index!);
    // The spend leaves a note for the frozen-notes refund to take.
    const anchor = await portal.transfer(newAccount.address, newAccount.address, DEPOSITED);
    await setup.waitForReceiptProven(anchor);
    expect(await portal.getPrivateBalance(newAccount.address)).toBe(DEPOSITED);
    expect(await portal.getPrivateBalance(oldAccount.address)).toBe(0n);
  }

  /** Freezes the portal, and passkey B alone refunds the new address's note. */
  async function refundWithPasskeyB(): Promise<void> {
    await portal.freeze();
    const notesToRefund = await portal.refundableFrozenNotes(newAccount.address);
    expect(notesToRefund).toHaveLength(1);
    expect(notesToRefund[0].amount.toBigInt()).toBe(DEPOSITED);
    const authorizer = setup.passkeyAccount(newAccount.address).authorizer;
    expect(authorizer.kind === 'passkey' && authorizer.signer.publicKey).toEqual(passkeyB.publicKey);
    const l1Recipient = EthAddress.fromString(privateKeyToAccount(generatePrivateKey()).address);
    await portal.refundFrozenNotes({ owner: newAccount.address, l1Recipient, notesToRefund });
    expect(await portal.getPublicTokenBalance(l1Recipient)).toBe(DEPOSITED);
  }
});
