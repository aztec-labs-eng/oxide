import {
  CANONICAL_ENTRY_POINT_V08,
  type Call,
  type PackedUserOperation,
  type R1PublicKeyArg,
  buildUserOp,
  deployAccount,
  deployOxideAccountFactory,
  depositToEntryPoint,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeSetData,
  getAccountData,
  getAccountNonce,
  getAuthKeys,
  getBootstrapOwner,
  getEntryPointDeposit,
  getUserOpHash,
  handleOps,
  predictAccountAddress,
  predictAccountAddressLocally,
  signK1UserOpHash,
} from '@oxide/l1-contracts';

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  keccak256,
  parseEther,
  stringToHex,
  toBytes,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';

import { type L1Chain, startL1Chain } from './test_utils/l1/chain.js';
import { deployCanonicalEntryPoint } from './test_utils/l1/entry_point.js';
import { BOOTSTRAP_PRIVATE_KEY, DEPLOYER_PRIVATE_KEY, passkeySignature } from './test_utils/l1/smart_account.js';
import { P256_N, hashToScalar, privateR1KeyToPublicKey } from './utils.js';

describe('account e2e', () => {
  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let chain: L1Chain;

  beforeAll(async () => {
    chain = await startL1Chain({ hardfork: 'osaka' });
  });

  afterAll(async () => {
    await chain?.stop();
  });

  beforeEach(() => {
    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    publicClient = chain.publicClient;
    deployerWallet = chain.walletFor(deployer);
  });

  function k1Sign(userOpHash: Hex): Promise<Hex> {
    return signK1UserOpHash(bootstrap, userOpHash);
  }

  // Key index 0 + a WebAuthn assertion from `r1Scalar`.
  function r1Sign(r1Scalar: bigint): (userOpHash: Hex) => Hex {
    return userOpHash => passkeySignature(r1Scalar, userOpHash);
  }

  function addAuthKeyCall(account: Address, key: R1PublicKeyArg): Call {
    return { target: account, value: 0n, data: encodeAddAuthKey(key, '0x') };
  }

  // Builds a UserOp executing `calls` as the account, signed with `signUserOpHash`. The account pays its own gas,
  // from its balance or from its EntryPoint deposit. `initCode` deploys the account in the same op.
  async function buildOp(
    account: Address,
    calls: Call[],
    signUserOpHash: (userOpHash: Hex) => Hex | Promise<Hex>,
    initCode?: Hex,
  ): Promise<PackedUserOperation> {
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, account);
    const userOp = buildUserOp({ sender: account, nonce, callData: encodeExecuteBatch(calls), initCode });
    userOp.signature = await signUserOpHash(await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOp));
    return userOp;
  }

  // Funds the account's EntryPoint deposit, the ledger the EntryPoint draws an op's prefund from. The deposit is
  // keyed by address, so it works before the account is deployed.
  async function fundDeposit(account: Address): Promise<void> {
    await depositToEntryPoint(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, account, parseEther('1'), {
      waitForReceipt: true,
    });
  }

  // Deploys the account and installs `r1Key` through a k1-signed UserOp paid from the account's EntryPoint
  // deposit, so the account itself never holds funds.
  async function deployAndInstallR1Key(factory: Address, r1Key: R1PublicKeyArg): Promise<Address> {
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });
    await fundDeposit(account);
    const userOp = await buildOp(account, [addAuthKeyCall(account, r1Key)], k1Sign);
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });
    return account;
  }

  test('deploys an account at its deterministic address with no r1 keys', async () => {
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const predicted = await predictAccountAddress(publicClient, factory, bootstrap.address);
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });

    expect(account.toLowerCase()).toBe(predicted.toLowerCase());
    // The RPC-free prediction must match the factory's CREATE2 rule exactly.
    expect(predictAccountAddressLocally(factory, bootstrap.address).toLowerCase()).toBe(predicted.toLowerCase());
    expect((await getBootstrapOwner(publicClient, account)).toLowerCase()).toBe(bootstrap.address.toLowerCase());
    expect((await getAuthKeys(publicClient, account)).length).toBe(0);
  });

  test('k1 key signs UserOps until the first r1 key is installed, then stops validating', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });

    // The account pays its ops' prefund from its own balance here.
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value: parseEther('1') } as any),
    });
    const installOp = await buildOp(account, [addAuthKeyCall(account, privateR1KeyToPublicKey(r1Scalar))], k1Sign);
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [installOp], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(1);

    // The bootstrap key is retired: a k1-signed UserOp no longer validates.
    const backupKey = privateR1KeyToPublicKey(hashToScalar('account-r1-backup', P256_N));
    const k1Op = await buildOp(account, [addAuthKeyCall(account, backupKey)], k1Sign);
    await expect(
      handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [k1Op], deployer.address),
    ).rejects.toThrow();

    // The installed r1 key drives the same operation.
    const r1Op = await buildOp(account, [addAuthKeyCall(account, backupKey)], r1Sign(r1Scalar));
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [r1Op], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
  });

  test('stores arbitrary KV data through a k1-signed UserOp', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });
    await fundDeposit(account);

    // Before any r1 key exists, the bootstrap key authorizes arbitrary operations — here a KV write.
    const key = keccak256(toBytes('xmtp'));
    const value = stringToHex('alice.xmtp.example');
    const userOp = await buildOp(account, [{ target: account, value: 0n, data: encodeSetData(key, value) }], k1Sign);
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect(await getAccountData(publicClient, account, key)).toBe(value);
    expect(await getAccountData(publicClient, account, keccak256(toBytes('unset')))).toBe('0x');
  });

  test('deploys the account and installs the r1 key in a single UserOp via initCode', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const r1Key = privateR1KeyToPublicKey(r1Scalar);

    // The account is not deployed; its EntryPoint deposit is funded ahead, then the op's initCode deploys it and
    // the batch installs the r1 key.
    const account = predictAccountAddressLocally(factory, bootstrap.address);
    expect(await publicClient.getCode({ address: account })).toBeUndefined();
    await fundDeposit(account);

    const userOp = await buildOp(
      account,
      [addAuthKeyCall(account, r1Key)],
      k1Sign,
      encodeAccountInitCode(factory, bootstrap.address),
    );
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect((await getBootstrapOwner(publicClient, account)).toLowerCase()).toBe(bootstrap.address.toLowerCase());
    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
    expect(await publicClient.getBalance({ address: account })).toBe(0n);

    // Control passed straight to the r1 key: it drives the next op.
    const backupKey = privateR1KeyToPublicKey(hashToScalar('account-r1-backup', P256_N));
    const r1Op = await buildOp(account, [addAuthKeyCall(account, backupKey)], r1Sign(r1Scalar));
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [r1Op], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
  });

  test('pays gas from its EntryPoint deposit while the account holds no balance', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar));

    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
    expect(await publicClient.getBalance({ address: account })).toBe(0n);

    const backupKey = privateR1KeyToPublicKey(hashToScalar('account-r1-deposit', P256_N));
    const userOp = await buildOp(account, [addAuthKeyCall(account, backupKey)], r1Sign(r1Scalar));
    const depositBefore = await getEntryPointDeposit(publicClient, CANONICAL_ENTRY_POINT_V08, account);
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
    // The account paid nothing from its balance; its EntryPoint deposit covered the gas.
    expect(await publicClient.getBalance({ address: account })).toBe(0n);
    expect(await getEntryPointDeposit(publicClient, CANONICAL_ENTRY_POINT_V08, account)).toBeLessThan(depositBefore);
  });

  test('relays an arbitrary call to another address after the r1 handover', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar));

    // Fund the account with the value it will move; its EntryPoint deposit (not its balance) pays the gas.
    const recipient = privateKeyToAccount(`0x${'11'.repeat(32)}`).address;
    const value = parseEther('0.5');
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value } as any),
    });
    expect(await publicClient.getBalance({ address: recipient })).toBe(0n);

    // The r1 key authorizes an arbitrary value transfer to a third party.
    const userOp = await buildOp(account, [{ target: recipient, value, data: '0x' }], r1Sign(r1Scalar));
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect(await publicClient.getBalance({ address: recipient })).toBe(value);
    // The account moved its full balance and spent nothing of it on gas.
    expect(await publicClient.getBalance({ address: account })).toBe(0n);
  });
});
