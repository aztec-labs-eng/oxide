import {
  CANONICAL_ENTRY_POINT_V08,
  type Call,
  OxideAccountAbi,
  type PackedUserOperation,
  type R1PublicKeyArg,
  buildUserOp,
  deployAccount,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeOxidePaymasterData,
  encodeSetData,
  fundPaymaster,
  getAccountData,
  getAccountNonce,
  getAuthKeys,
  getBootstrapOwner,
  getPaymasterDeposit,
  getPaymasterHash,
  getUserOpHash,
  handleOps,
  packPaymasterAndData,
  predictAccountAddress,
  predictAccountAddressLocally,
  signK1UserOpHash,
  verifyR1UserOpSignature,
} from '@oxide/l1-contracts';
import {
  SoftwareR1Key,
  keyForVector,
  r1UserOpSignatureVectors,
} from '@oxide/l1-contracts/testing/r1_user_op_signature_vectors.js';

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import {
  type Address,
  ExecutionRevertedError,
  type Hex,
  type PublicClient,
  RpcRequestError,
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

// Off-chain sponsor whose secp256k1 key the verifying paymaster trusts.
const SPONSOR_PRIVATE_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
describe('account e2e', () => {
  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let sponsor: PrivateKeyAccount;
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
    sponsor = privateKeyToAccount(SPONSOR_PRIVATE_KEY);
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

  // Builds a self-funded UserOp executing `calls` as the account, signed with `signUserOpHash`.
  async function buildOp(
    account: Address,
    calls: Call[],
    signUserOpHash: (userOpHash: Hex) => Hex | Promise<Hex>,
  ): Promise<PackedUserOperation> {
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, account);
    const userOp = buildUserOp({ sender: account, nonce, callData: encodeExecuteBatch(calls) });
    userOp.signature = await signUserOpHash(await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOp));
    return userOp;
  }

  async function deployAndInstallR1Key(factory: Address, r1Key: R1PublicKeyArg, paymaster?: Address): Promise<Address> {
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });
    let userOp: PackedUserOperation;
    if (paymaster) {
      userOp = await buildSponsoredOp(account, paymaster, sponsor, [addAuthKeyCall(account, r1Key)], k1Sign);
    } else {
      await publicClient.waitForTransactionReceipt({
        hash: await deployerWallet.sendTransaction({ to: account, value: parseEther('1') } as any),
      });
      userOp = await buildOp(account, [addAuthKeyCall(account, r1Key)], k1Sign);
    }
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });
    return account;
  }

  // Deploys and funds a paymaster trusting `sponsor`, allow-listing `deployer` as the bundler, and funds its
  // EntryPoint deposit.
  async function deployFundedPaymaster(): Promise<Address> {
    const paymaster = await deployOxidePaymaster(
      deployerWallet,
      publicClient,
      CANONICAL_ENTRY_POINT_V08,
      sponsor.address,
      deployer.address,
    );
    await fundPaymaster(deployerWallet, publicClient, paymaster, parseEther('1'));
    return paymaster;
  }

  // Builds a UserOp executing `calls` as the account, sponsored by the paymaster: `signer` signs the
  // paymaster hash, then `signUserOpHash` signs the full userOpHash for the account. `initCode` deploys
  // the account in the same op.
  async function buildSponsoredOp(
    account: Address,
    paymaster: Address,
    signer: PrivateKeyAccount,
    calls: Call[],
    signUserOpHash: (userOpHash: Hex) => Hex | Promise<Hex>,
    initCode?: Hex,
  ): Promise<PackedUserOperation> {
    const callData = encodeExecuteBatch(calls);
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, account);

    // Sponsorship validity window; 0/0 means no lower bound and never expires. The same values must
    // go into the paymaster hash and the paymasterData, or the recovered signer won't match.
    const validUntil = 0n;
    const validAfter = 0n;
    const pmGas = { ver: 100_000n, post: 50_000n };

    const userOp = buildUserOp({
      sender: account,
      nonce,
      callData,
      initCode,
      paymasterAndData: packPaymasterAndData(
        paymaster,
        pmGas.ver,
        pmGas.post,
        encodeOxidePaymasterData(validUntil, validAfter),
      ),
    });

    // Sponsor signs the paymaster's getHash (independent of the account signature).
    const sponsorSig = await signer.signMessage({
      message: { raw: await getPaymasterHash(publicClient, paymaster, userOp, validUntil, validAfter) },
    });
    userOp.paymasterAndData = packPaymasterAndData(
      paymaster,
      pmGas.ver,
      pmGas.post,
      encodeOxidePaymasterData(validUntil, validAfter, sponsorSig),
    );

    // The account signs the full userOpHash (now including the sponsor-signed paymasterAndData).
    userOp.signature = await signUserOpHash(await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOp));
    return userOp;
  }

  // A sponsored "add a backup key" UserOp: the account calls itself to append a new r1 key.
  function buildSponsoredAddKeyOp(
    account: Address,
    paymaster: Address,
    r1Scalar: bigint,
    signer: PrivateKeyAccount,
  ): Promise<PackedUserOperation> {
    const backupKey = privateR1KeyToPublicKey(hashToScalar('account-r1-sponsored', P256_N));
    return buildSponsoredOp(account, paymaster, signer, [addAuthKeyCall(account, backupKey)], r1Sign(r1Scalar));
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

    // The k1-signed UserOp installs the r1 key (deployAndInstallR1Key drives it through the EntryPoint).
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar));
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

  test('judges every UserOp signature vector as the account does', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const root = SoftwareR1Key.fromLabel('account-r1-vectors');
    const backup = SoftwareR1Key.fromLabel('account-r1-vectors-backup');
    const account = await deployAndInstallR1Key(factory, root.key);
    const addBackup = await buildOp(account, [addAuthKeyCall(account, backup.key)], hash => root.sign(hash));
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [addBackup], deployer.address, {
      waitForReceipt: true,
    });
    const keys = (await getAuthKeys(publicClient, account)).map(entry => entry.key);
    expect(keys).toEqual([root.key, backup.key]);

    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, account);
    const op = buildUserOp({ sender: account, nonce, callData: encodeExecuteBatch([]) });
    const userOpHash = await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, op);
    const vectors = r1UserOpSignatureVectors(root, backup, userOpHash);

    // Only an execution failure the node answered with counts as a revert: a revert proper (code 3) or an EVM halt
    // such as running out of gas, which anvil reports as "EVM error <reason>". Anything else is the test's problem.
    const isExecutionFailure = (err: unknown): boolean => {
      for (let cause: unknown = err; cause instanceof Error; cause = cause.cause) {
        if (cause instanceof RpcRequestError) {
          return cause.code === ExecutionRevertedError.code || /^EVM error |execution reverted/.test(cause.details);
        }
      }
      return false;
    };
    // The EntryPoint's view of `validateUserOp`: 0 is valid, anything else is a refusal, and so is a revert.
    const onChain = async (signature: Hex): Promise<boolean | 'reverts'> => {
      try {
        const { result } = await publicClient.simulateContract({
          address: account,
          abi: OxideAccountAbi,
          functionName: 'validateUserOp',
          args: [{ ...op, signature }, userOpHash, 0n],
          account: CANONICAL_ENTRY_POINT_V08,
        });
        return result === 0n;
      } catch (err) {
        if (isExecutionFailure(err)) {
          return 'reverts';
        }
        throw err;
      }
    };
    // The account looks the key up by the signature's index; the export takes the key it is given.
    const local = (signature: Hex): boolean => {
      const key = keyForVector(keys, signature);
      return !!key && verifyR1UserOpSignature(signature, userOpHash, key).valid;
    };
    for (const [name, vector] of Object.entries(vectors)) {
      const verdict = { local: local(vector.signature), account: await onChain(vector.signature) };
      expect({ name, local: verdict.local }).toEqual({ name, local: verdict.account === true });
      expect({ name, account: verdict.account }).toEqual({ name, account: vector.reverts ? 'reverts' : vector.valid });
    }
  });

  test('stores arbitrary KV data through a k1-signed sponsored UserOp', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const paymaster = await deployFundedPaymaster();
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });

    // Before any r1 key exists, the bootstrap key authorizes arbitrary operations — here a KV write.
    const key = keccak256(toBytes('xmtp'));
    const value = stringToHex('alice.xmtp.example');
    const userOp = await buildSponsoredOp(
      account,
      paymaster,
      sponsor,
      [{ target: account, value: 0n, data: encodeSetData(key, value) }],
      k1Sign,
    );
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect(await getAccountData(publicClient, account, key)).toBe(value);
    expect(await getAccountData(publicClient, account, keccak256(toBytes('unset')))).toBe('0x');
  });

  test('deploys the account and installs the r1 key in a single sponsored UserOp via initCode', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const paymaster = await deployFundedPaymaster();
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const r1Key = privateR1KeyToPublicKey(r1Scalar);

    // The account is not deployed; the op's initCode deploys it, then the batch installs the r1 key.
    const account = predictAccountAddressLocally(factory, bootstrap.address);
    expect(await publicClient.getCode({ address: account })).toBeUndefined();

    const userOp = await buildSponsoredOp(
      account,
      paymaster,
      sponsor,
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
    const r1Op = await buildSponsoredOp(
      account,
      paymaster,
      sponsor,
      [addAuthKeyCall(account, backupKey)],
      r1Sign(r1Scalar),
    );
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [r1Op], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
  });

  test('sponsors UserOps via a verifying paymaster while the account holds no balance', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const paymaster = await deployFundedPaymaster();
    const r1Scalar = hashToScalar('account-r1', P256_N);
    // The r1 install itself is a sponsored k1-signed UserOp — the account never holds funds.
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar), paymaster);

    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
    expect(await publicClient.getBalance({ address: account })).toBe(0n);

    const userOp = await buildSponsoredAddKeyOp(account, paymaster, r1Scalar, sponsor);
    const depositBefore = await getPaymasterDeposit(publicClient, CANONICAL_ENTRY_POINT_V08, paymaster);
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
    // The account paid nothing; the paymaster's deposit covered the gas.
    expect(await publicClient.getBalance({ address: account })).toBe(0n);
    expect(await getPaymasterDeposit(publicClient, CANONICAL_ENTRY_POINT_V08, paymaster)).toBeLessThan(depositBefore);
  });

  test('relays a sponsored arbitrary call to another address after the r1 handover', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const paymaster = await deployFundedPaymaster();
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar), paymaster);

    // Fund the account with the value it will move; the paymaster (not the account) pays the gas.
    const recipient = privateKeyToAccount(`0x${'11'.repeat(32)}`).address;
    const value = parseEther('0.5');
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value } as any),
    });
    expect(await publicClient.getBalance({ address: recipient })).toBe(0n);

    // The r1 key authorizes an arbitrary value transfer to a third party, sponsored and relayed.
    const userOp = await buildSponsoredOp(
      account,
      paymaster,
      sponsor,
      [{ target: recipient, value, data: '0x' }],
      r1Sign(r1Scalar),
    );
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect(await publicClient.getBalance({ address: recipient })).toBe(value);
    // The account moved its full balance and spent nothing on gas.
    expect(await publicClient.getBalance({ address: account })).toBe(0n);
  });

  test('rejects a UserOp the paymaster signer did not authorize', async () => {
    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar));
    const paymaster = await deployFundedPaymaster();

    // The paymaster hash is signed by the deployer, not the trusted sponsor.
    const userOp = await buildSponsoredAddKeyOp(account, paymaster, r1Scalar, deployer);

    await expect(
      handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address),
    ).rejects.toThrow();
  });
});
