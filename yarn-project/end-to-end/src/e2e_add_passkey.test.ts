// A passkey addition: passkey A signs an AddPasskey SIPA that adds passkey B. The addition moves the funds to a new L2
// address that commits the passkey set {A, B}. After a freeze, B refunds that address's note.
import { Fr } from '@aztec-labs/aztec.js/fields';
import { getLogger } from '@aztec-labs/end-to-end/fixtures/utils.js';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type PasskeyTestAccountData,
  StubPasskeySigner,
  getPasskeyTestAccountData,
} from '@oxide/deploy-lib/passkey_test_account/index.js';
import {
  ADD_PASSKEY_SWEEP_FEE,
  CANONICAL_ENTRY_POINT_V08,
  NamePortalAbi,
  NameRegistryAbi,
  OxidePortalAbi,
  type UserRecordArg,
  blessForwardingTable,
  blessSIPAImplementation,
  buildR1InstallUserOp,
  deployAddPasskeySIPA,
  deployNamePortal,
  deployOperationExecutor,
  deployOxideAccountFactory,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  getUserRecord,
  handleOps,
  setUserRecord,
  signK1UserOpHash,
} from '@oxide/l1-contracts';
import { BroadcasterContract } from '@oxide/noir-contracts.js/Broadcaster';
import {
  type AddPasskeySipa,
  buildAddPasskeySipa,
  buildAddPasskeySweep,
  findPasskey,
} from '@oxide/oxide-client/add_passkey.js';
import { broadcastL1Operation } from '@oxide/oxide-client/broadcaster.js';
import { fetchSipaEvents, notifySipaRecipient } from '@oxide/oxide-client/sipa_events.js';
import {
  type BroadcastL1Operation,
  L1OperationCondition,
  computeL1OperationId,
} from '@oxide/oxide-lib/l1_operation_calldata.js';
import { DEFAULT_FLASHBOTS_BLOCK_RANGE } from '@oxide/oxide-relayer';

import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { type Address, type Hex, type PublicClient, bytesToHex, createPublicClient, getContract, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { deployTestForwardingTable } from './test_utils/deposit/forwarding_table.js';
import { ENCRYPTED_WALLET_KEY, deployNamedAccount } from './test_utils/deposit/identity_sweeps.js';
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
const RELAYER_KEY = getL1PrivateKey(9);
const RELAYER_ADDRESS = privateKeyToAccount(RELAYER_KEY).address;
const logger = getLogger();

describe('e2e_add_passkey', () => {
  jest.setTimeout(TIMEOUT);

  let passkeyA: StubPasskeySigner;
  let passkeyB: AddedPasskey;
  let setup: RollupSetup;
  let publicClient: PublicClient;
  let portal: Portal;
  let broadcaster: BroadcasterContract;
  /** Commits the passkey set {A}. */
  let accountA: PasskeyTestAccountData;
  /** Commits the passkey set {A, B}, with B as its first signer. */
  let accountAB: PasskeyTestAccountData;
  let owner: Address;
  let accountMetadataRegistry: Address;
  let namePortal: Address;
  let accountFactory: Address;
  let forwardingTable: Address;
  let addPasskeyImplementation: Address;
  let executor: EthAddress;
  let record: UserRecordArg;

  beforeAll(async () => {
    // A passkey test account's first signer is its own passkey.
    accountA = await getPasskeyTestAccountData(Fr.random(), Fr.random());
    passkeyA = accountA.signers[0];
    accountAB = await getPasskeyTestAccountData(Fr.random(), Fr.random(), [passkeyA]);
    passkeyB = { signer: accountAB.signers[0], credentialId: bytesToHex(new Uint8Array(20).fill(0xb1)) };

    setup = await RollupSetup.create({ accounts: { passkey: [accountA, accountAB] } });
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

    logger.info('Deploying the AddPasskey SIPA implementation and the forwarding table');
    await deployCanonicalEntryPoint(l1Client, publicClient);
    forwardingTable = await deployTestForwardingTable(l1Client, publicClient, {
      rollupVersion: BigInt(rollupVersion),
      rows: [{ token: portal.token.address, portal: portal.portal.address.toString() as Address }],
    });
    executor = await deployOperationExecutor(l1Client);
    accountFactory = await deployOxideAccountFactory(l1Client, publicClient);
    namePortal = await deployNamePortal(
      l1Client,
      publicClient,
      nameRegistry,
      l1ContractAddresses.registryAddress.toString() as Address,
      accountFactory,
    );
    addPasskeyImplementation = await deployAddPasskeySIPA(l1Client, publicClient, {
      accountFactory,
      nameRegistry,
      namePortal,
    });
    await blessSIPAImplementation(l1Client, publicClient, sipaFactory, addPasskeyImplementation);
    await blessForwardingTable(l1Client, publicClient, sipaFactory, forwardingTable);

    accountMetadataRegistry = await publicClient.readContract({
      address: nameRegistry,
      abi: NameRegistryAbi,
      functionName: 'accountMetadataRegistry',
    });
    // The suite's L1 account stands in for the registration controller.
    expect(DOMAIN_OWNER.address).toBe(l1Client.account.address);

    logger.info('Funding the first L2 address');
    await portal.depositAndStore(accountA.address, AMOUNT);
    expect(await portal.getPrivateBalance(accountA.address)).toBe(AMOUNT);
  }, TIMEOUT);

  afterAll(async () => {
    await setup?.teardown();
  });

  it('adds passkey B, and B refunds the new address', async () => {
    logger.info('1. Creating the L1 account with passkey A');
    await createAccountWithPasskeyA();

    logger.info('2. Adding passkey B');
    await addPasskey({ from: accountA, to: accountAB, add: passkeyB, keysAfter: [passkeyA, passkeyB.signer] });

    logger.info('3. Refunding with passkey B');
    await refundWithPasskeyB();
  });

  /** Deploys `owner` with passkey A, claims a name and points its record to the first L2 address. */
  async function createAccountWithPasskeyA(): Promise<void> {
    const { l1Client, rollupVersion } = setup.context.deployL1ContractsValues;
    const named = await deployNamedAccount(l1Client, publicClient, {
      contracts: {
        nameRegistry: setup.nameRegistry.toString() as Address,
        accountMetadataRegistry,
        sipaFactory: setup.sipaFactory.toString() as Address,
        accountFactory,
      },
      domainOwner: DOMAIN_OWNER,
      nonce: 0n,
      name: 'add-passkey.oxide.eth',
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
      l2Address: accountA.address.toString() as Hex,
      rollupVersion: BigInt(rollupVersion),
      publicKey: RESOLVER_OPERATOR_PUBLIC_KEY.toCoordinates(),
      resolverOperator: l1Client.account.address,
    };
    await setUserRecord(l1Client, publicClient, accountMetadataRegistry, owner, record);
  }

  /**
   * Moves `from` to `to` with an AddPasskey SIPA that passkey A signs. The account ends with `keysAfter`, in order.
   */
  async function addPasskey(args: AddPasskeyChange & { from: PasskeyTestAccountData }): Promise<void> {
    const addition = await buildSipa(args.to, args.add);
    const operation = signWithPasskeyA(addition);
    const [amount, balancesBefore] = await Promise.all([portal.getPrivateBalance(args.from.address), readL1Balances()]);
    await withdrawToAddPasskeySipa(args.from, args.to, amount, addition, operation);
    const deposit = await expectAddedAndDeposited(addition, args, depositOf(amount), balancesBefore);
    await claimOnL2(args.from, args.to, addition, deposit);
    record = addition.newRecord;
  }

  /** One user operation adds `add` and points the record to `to`. */
  function buildSipa(to: PasskeyTestAccountData, add: AddedPasskey): Promise<AddPasskeySipa> {
    return buildAddPasskeySipa(publicClient, {
      sipaFactory: setup.sipaFactory.toString() as Address,
      implementation: addPasskeyImplementation,
      forwardingTable,
      metadataRegistry: accountMetadataRegistry,
      namePortal,
      rollupVersion: BigInt(setup.context.deployL1ContractsValues.rollupVersion),
      owner,
      record,
      recipient: to.address,
      add: {
        passkey: privateR1KeyToPublicKey(add.signer.privateScalar),
        credentialId: add.credentialId,
        encryptedWalletKey: ENCRYPTED_WALLET_KEY,
      },
    });
  }

  /** The broadcast operation that deploys and sweeps the add-passkey SIPA with passkey A's signature. */
  function signWithPasskeyA(addition: AddPasskeySipa): BroadcastL1Operation {
    const token = portal.token.address;
    return buildAddPasskeySweep(addition, passkeySignature(passkeyA.privateScalar, addition.userOpHash), {
      sipaFactory: setup.sipaFactory.toString() as Address,
      token,
      operationExecutor: executor.toString() as Address,
      depositSubsidy: portal.depositSubsidyAddress.toString() as Address,
      condition: L1OperationCondition.balance(EthAddress.fromString(token), EthAddress.fromString(addition.sipa)),
    });
  }

  async function readL1Balances() {
    const [relayer, ownerEth] = await Promise.all([
      portal.token.read.balanceOf([RELAYER_ADDRESS]),
      publicClient.getBalance({ address: owner }),
    ]);
    return { relayer, ownerEth };
  }

  /**
   * Withdraws `amount` from `from` to the add-passkey SIPA with its notification and sweep, and waits for the relayer.
   */
  async function withdrawToAddPasskeySipa(
    from: PasskeyTestAccountData,
    to: PasskeyTestAccountData,
    amount: bigint,
    addition: AddPasskeySipa,
    operation: BroadcastL1Operation,
  ): Promise<void> {
    // The withdrawal tip and the sweep fee clear the relayer's floor at this price.
    await setEthUsdPrice(setup, FLOOR_CLEARING_ETH_USD);
    const relayer = await RelayerHarness.start({
      rollupSetup: setup,
      tempDirPrefix: 'oxide-add-passkey-',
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
        signer: { backend: 'env', privateKeyEnvVar: 'OXIDE_E2E_ADD_PASSKEY_RELAYER_KEY' },
        l1OperationsPollIntervalMs: 1000,
        disableSubmission: false,
        allowUnprofitable: false,
        l1OperationsSubmission: { retryBackoffMs: 0, maxPendingAgeMs: 48 * 60 * 60_000 },
      },
    });
    try {
      const { receipt, withdrawals } = await portal
        .withdrawOps(
          from.address,
          EthAddress.fromString(addition.sipa),
          amount,
          WITHDRAWAL_TIP,
          0n, // proverTip
          broadcaster,
        )
        .submit(from.address, [
          notifySipaRecipient(portal.contract, to.address, {
            sharedSecretSalt: addition.sharedSecretSalt,
            resweepable: false,
            intentHash: addition.deployArgs.intentHash,
          }),
          broadcastL1Operation(broadcaster, operation),
        ]);
      const withdrawalId = withdrawals[0].finalizationRequest!.operationId;
      await waitForOperation(relayer, withdrawalId, 'Withdrawal operation');
      await setup.waitForReceiptProven(receipt);
      await waitForOperationStatus(relayer, withdrawalId, 'Withdrawal operation', 'executed');
      const operationId = computeL1OperationId(operation);
      const executed = await waitForOperationStatus(relayer, operationId, 'Add-passkey operation', 'executed');
      expect(executed.l2TxHash).toBe(receipt.txHash.toString());
      relayer.assertHealthy();
    } finally {
      await relayer.stop();
    }
  }

  /**
   * Checks the account and record after the addition, the name notification, the deposit and the tips. Returns the
   * deposit.
   */
  async function expectAddedAndDeposited(
    addition: AddPasskeySipa,
    change: AddPasskeyChange,
    deposited: bigint,
    balancesBefore: Awaited<ReturnType<typeof readL1Balances>>,
  ) {
    const notificationTx = await expectAdded(addition, change, balancesBefore.ownerEth);
    const deposit = await expectDeposited(addition.intent.recipientCommitment, deposited);
    expect(deposit.transactionHash).toBe(notificationTx);
    expect(await portal.token.read.balanceOf([addition.sipa])).toBe(0n);
    expect(await portal.token.read.balanceOf([RELAYER_ADDRESS])).toBe(
      balancesBefore.relayer + WITHDRAWAL_TIP + ADD_PASSKEY_SWEEP_FEE,
    );
    return deposit;
  }

  async function expectAdded(addition: AddPasskeySipa, change: AddPasskeyChange, ownerEthBefore: bigint): Promise<Hex> {
    const authKeys = await getAuthKeys(publicClient, owner);
    expect(authKeys.map(({ key }) => key)).toEqual(
      change.keysAfter.map(signer => privateR1KeyToPublicKey(signer.privateScalar)),
    );
    // A new device finds the added passkey and the wallet key encrypted to it by the passkey's credential ID.
    expect(await findPasskey(publicClient, owner, change.add.credentialId)).toEqual({
      index: BigInt(change.keysAfter.indexOf(change.add.signer)),
      passkey: privateR1KeyToPublicKey(change.add.signer.privateScalar),
      encryptedWalletKey: ENCRYPTED_WALLET_KEY,
    });
    // Passkey A keeps the metadata it was installed with.
    expect(authKeys[0].metadata).toBe('0x');
    expect(await getUserRecord(publicClient, accountMetadataRegistry, owner)).toEqual(addition.newRecord);
    expect(await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, owner)).toBe(addition.intent.nonce + 1n);
    // The account paid no gas for its operation.
    expect(await publicClient.getBalance({ address: owner })).toBe(ownerEthBefore);
    const notified = await getContract({
      address: namePortal,
      abi: NamePortalAbi,
      client: publicClient,
    }).getEvents.NameNotified({ user: owner }, { fromBlock: 0n });
    const toNew = notified.filter(({ args }) => args.l2Recipient === change.to.address.toString());
    expect(toNew).toHaveLength(1);
    return toNew[0].transactionHash;
  }

  async function expectDeposited(recipientCommitment: Hex, deposited: bigint) {
    const deposits = await getContract({
      address: portal.portal.address.toString() as Address,
      abi: OxidePortalAbi,
      client: publicClient,
    }).getEvents.Deposit({ recipientCommitment }, { fromBlock: 0n });
    expect(deposits).toHaveLength(1);
    expect(deposits[0].args.amount).toBe(deposited);
    return deposits[0];
  }

  /** `to` finds the deposit through the SIPA notification, claims it and spends it to itself. */
  async function claimOnL2(
    from: PasskeyTestAccountData,
    to: PasskeyTestAccountData,
    addition: AddPasskeySipa,
    deposit: Awaited<ReturnType<typeof expectDeposited>>,
  ): Promise<void> {
    const amount = deposit.args.amount!;
    const [event] = await fetchSipaEvents(setup.context.wallet, portal.contract.address, to.address);
    expect(event.sharedSecretSalt.equals(addition.sharedSecretSalt)).toBe(true);
    expect(event.intentHash).toBe(addition.deployArgs.intentHash);
    await setup.makeInboxMessageConsumable(Fr.fromString(deposit.args.key!));
    await portal.storeDeposit(to.address, amount, event.sharedSecretSalt, deposit.args.index!);
    // The spend leaves a note for the frozen-notes refund to take.
    const anchor = await portal.transfer(to.address, to.address, amount);
    await setup.waitForReceiptProven(anchor);
    expect(await portal.getPrivateBalance(to.address)).toBe(amount);
    expect(await portal.getPrivateBalance(from.address)).toBe(0n);
  }

  /** Freezes the portal, and passkey B refunds the new address's note. */
  async function refundWithPasskeyB(): Promise<void> {
    await portal.freeze();
    // The addition of B takes the withdrawal tip and the sweep fee.
    const refunded = depositOf(AMOUNT);
    const notesToRefund = await portal.refundableFrozenNotes(accountAB.address);
    expect(notesToRefund).toHaveLength(1);
    expect(notesToRefund[0].amount.toBigInt()).toBe(refunded);
    const { signer } = setup.passkeyAccount(accountAB.address);
    expect(signer.kind === 'passkey' && signer.passkeySigner.publicKey).toEqual(passkeyB.signer.publicKey);
    const l1Recipient = EthAddress.fromString(privateKeyToAccount(generatePrivateKey()).address);
    await portal.refundFrozenNotes({ owner: accountAB.address, l1Recipient, notesToRefund });
    expect(await portal.getPublicTokenBalance(l1Recipient)).toBe(refunded);
  }
});

/**
 * What an address deposits after a passkey addition withdraws `amount` from it: the withdrawal tip and the sweep fee
 * go.
 */
function depositOf(amount: bigint): bigint {
  return amount - WITHDRAWAL_TIP - ADD_PASSKEY_SWEEP_FEE;
}

/** A passkey that an addition adds, with its stand-in WebAuthn credential ID. */
type AddedPasskey = { signer: StubPasskeySigner; credentialId: Hex };

/** A passkey addition's target address, the passkey it adds, and the account's keys after it. */
type AddPasskeyChange = {
  to: PasskeyTestAccountData;
  add: AddedPasskey;
  keysAfter: StubPasskeySigner[];
};
