import { startAnvil } from '@aztec/ethereum/test';

import {
  type Call,
  EntryPointAbi,
  type PackedUserOperation,
  type R1PublicKeyArg,
  buildUserOp,
  deployAccount,
  deployEntryPoint,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  encodeAccountInitCode,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeOxidePaymasterData,
  encodeR1UserOpSignature,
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
} from '@oxide/l1-contracts';

import { afterAll, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  parseEther,
  stringToHex,
  toBytes,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { hashToScalar, privateR1KeyToPublicKey, webAuthnSign } from './utils.js';

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

const DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const BOOTSTRAP_PRIVATE_KEY = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
// Off-chain sponsor whose secp256k1 key the verifying paymaster trusts.
const SPONSOR_PRIVATE_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
// The account pins `entryPoint()` to the canonical v0.8 address, so the EntryPoint must live there.
const CANONICAL_ENTRY_POINT = '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108' as Address;

describe('account e2e', () => {
  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let sponsor: PrivateKeyAccount;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let rpcUrl: string;
  let stopAnvil: () => Promise<void>;

  beforeAll(async () => {
    // WebAuthn assertions verify P256 signatures through the EIP-7951 precompile, which anvil provides from the osaka
    // hardfork.
    ({ rpcUrl, stop: stopAnvil } = await startAnvil({ port: 0, hardfork: 'osaka' }));
  });

  afterAll(async () => {
    await stopAnvil?.();
  });

  beforeEach(() => {
    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    sponsor = privateKeyToAccount(SPONSOR_PRIVATE_KEY);
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
  });

  function k1Sign(userOpHash: Hex): Promise<Hex> {
    return signK1UserOpHash(bootstrap, userOpHash);
  }

  // Key index 0 + a WebAuthn assertion from `r1Scalar`.
  function r1Sign(r1Scalar: bigint): (userOpHash: Hex) => Hex {
    return userOpHash => encodeR1UserOpSignature(0n, webAuthnSign(r1Scalar, userOpHash));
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
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT, account);
    const userOp = buildUserOp({ sender: account, nonce, callData: encodeExecuteBatch(calls) });
    userOp.signature = await signUserOpHash(await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT, userOp));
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
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address, {
      waitForReceipt: true,
    });
    return account;
  }

  // Deploys the EntryPoint and relocates its runtime to the canonical address the account expects. The
  // EntryPoint's SenderCreator (which runs `initCode`) only accepts calls from the EntryPoint address baked
  // into it at construction, so that immutable is patched to the canonical address too.
  async function deployCanonicalEntryPoint(): Promise<void> {
    const deployed = await deployEntryPoint(deployerWallet, publicClient);
    const runtime = await publicClient.getCode({ address: deployed });
    await publicClient.request({ method: 'anvil_setCode' as any, params: [CANONICAL_ENTRY_POINT, runtime] as any });

    const senderCreator = (await publicClient.readContract({
      address: deployed,
      abi: EntryPointAbi,
      functionName: 'senderCreator',
    } as any)) as Address;
    const scRuntime = (await publicClient.getCode({ address: senderCreator }))!;
    const patched = scRuntime.split(deployed.slice(2).toLowerCase()).join(CANONICAL_ENTRY_POINT.slice(2).toLowerCase());
    await publicClient.request({ method: 'anvil_setCode' as any, params: [senderCreator, patched] as any });
  }

  // Deploys and funds a paymaster trusting `sponsor`, allow-listing `deployer` as the bundler, and funds its
  // EntryPoint deposit.
  async function deployFundedPaymaster(): Promise<Address> {
    const paymaster = await deployOxidePaymaster(
      deployerWallet,
      publicClient,
      CANONICAL_ENTRY_POINT,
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
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT, account);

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
    userOp.signature = await signUserOpHash(await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT, userOp));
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
    await deployCanonicalEntryPoint();
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);

    // The k1-signed UserOp installs the r1 key (deployAndInstallR1Key drives it through the EntryPoint).
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar));
    expect((await getAuthKeys(publicClient, account)).length).toBe(1);

    // The bootstrap key is retired: a k1-signed UserOp no longer validates.
    const backupKey = privateR1KeyToPublicKey(hashToScalar('account-r1-backup', P256_N));
    const k1Op = await buildOp(account, [addAuthKeyCall(account, backupKey)], k1Sign);
    await expect(
      handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [k1Op], deployer.address),
    ).rejects.toThrow();

    // The installed r1 key drives the same operation.
    const r1Op = await buildOp(account, [addAuthKeyCall(account, backupKey)], r1Sign(r1Scalar));
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [r1Op], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
  });

  test('stores arbitrary KV data through a k1-signed sponsored UserOp', async () => {
    await deployCanonicalEntryPoint();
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
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect(await getAccountData(publicClient, account, key)).toBe(value);
    expect(await getAccountData(publicClient, account, keccak256(toBytes('unset')))).toBe('0x');
  });

  test('deploys the account and installs the r1 key in a single sponsored UserOp via initCode', async () => {
    await deployCanonicalEntryPoint();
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
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address, {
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
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [r1Op], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
  });

  test('sponsors UserOps via a verifying paymaster while the account holds no balance', async () => {
    await deployCanonicalEntryPoint();
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const paymaster = await deployFundedPaymaster();
    const r1Scalar = hashToScalar('account-r1', P256_N);
    // The r1 install itself is a sponsored k1-signed UserOp — the account never holds funds.
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar), paymaster);

    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
    expect(await publicClient.getBalance({ address: account })).toBe(0n);

    const userOp = await buildSponsoredAddKeyOp(account, paymaster, r1Scalar, sponsor);
    const depositBefore = await getPaymasterDeposit(publicClient, CANONICAL_ENTRY_POINT, paymaster);
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
    // The account paid nothing; the paymaster's deposit covered the gas.
    expect(await publicClient.getBalance({ address: account })).toBe(0n);
    expect(await getPaymasterDeposit(publicClient, CANONICAL_ENTRY_POINT, paymaster)).toBeLessThan(depositBefore);
  });

  test('relays a sponsored arbitrary call to another address after the r1 handover', async () => {
    await deployCanonicalEntryPoint();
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
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect(await publicClient.getBalance({ address: recipient })).toBe(value);
    // The account moved its full balance and spent nothing on gas.
    expect(await publicClient.getBalance({ address: account })).toBe(0n);
  });

  test('rejects a UserOp the paymaster signer did not authorize', async () => {
    await deployCanonicalEntryPoint();
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndInstallR1Key(factory, privateR1KeyToPublicKey(r1Scalar));
    const paymaster = await deployFundedPaymaster();

    // The paymaster hash is signed by the deployer, not the trusted sponsor.
    const userOp = await buildSponsoredAddKeyOp(account, paymaster, r1Scalar, deployer);

    await expect(
      handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address),
    ).rejects.toThrow();
  });
});
