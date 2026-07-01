import {
  type Call,
  OxideAccountAbi,
  type PackedUserOperation,
  type R1KeyArg,
  buildUpgradeDigest,
  buildUserOp,
  deployAccount,
  deployEntryPoint,
  deployOxideAccountFactory,
  deployOxidePaymaster,
  encodeExecuteBatch,
  encodeOxidePaymasterData,
  encodeUserOpSignature,
  fundPaymaster,
  getAccountNonce,
  getAuthKeys,
  getBootstrapOwner,
  getPaymasterDeposit,
  getPaymasterHash,
  getUserOpHash,
  handleOps,
  isUpgraded,
  packPaymasterAndData,
  predictAccountAddress,
  predictAccountAddressLocally,
  upgradeToR1,
} from '@oxide/l1-contracts';

import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  type Address,
  type PublicClient,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  parseEther,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { hashToScalar, p256R1Key, rpcUrl, webAuthnSign } from './utils.js';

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

  beforeEach(() => {
    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    sponsor = privateKeyToAccount(SPONSOR_PRIVATE_KEY);
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl()), ccipRead: false });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl()) });
  });

  // Deploys the bootstrap key's account via `factory` (relayed by the deployer) and hands it over to `r1Key`.
  async function deployAndUpgrade(factory: Address, r1Key: R1KeyArg): Promise<Address> {
    const { account } = await deployAccount(deployerWallet, publicClient, factory, bootstrap.address, {
      waitForReceipt: true,
    });
    const upgradeSig = await bootstrap.signMessage({
      message: { raw: buildUpgradeDigest(foundry.id, account, r1Key, '0x') },
    });
    await upgradeToR1(deployerWallet, publicClient, account, r1Key, '0x', upgradeSig, { waitForReceipt: true });
    return account;
  }

  // Deploys the EntryPoint and relocates its runtime to the canonical address the account expects.
  async function deployCanonicalEntryPoint(): Promise<void> {
    const deployed = await deployEntryPoint(deployerWallet, publicClient);
    const runtime = await publicClient.getCode({ address: deployed });
    await publicClient.request({ method: 'anvil_setCode' as any, params: [CANONICAL_ENTRY_POINT, runtime] as any });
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
  // paymaster hash, then the account's r1 key signs the full userOpHash.
  async function buildSponsoredOp(
    account: Address,
    paymaster: Address,
    r1Scalar: bigint,
    signer: PrivateKeyAccount,
    calls: Call[],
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

    // Account r1-signs the full userOpHash (now including the sponsor-signed paymasterAndData).
    userOp.signature = encodeUserOpSignature(
      0n,
      webAuthnSign(r1Scalar, await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT, userOp)),
    );
    return userOp;
  }

  // A sponsored "add a backup key" UserOp: the account calls itself to append a new r1 key.
  function buildSponsoredAddKeyOp(
    account: Address,
    paymaster: Address,
    r1Scalar: bigint,
    signer: PrivateKeyAccount,
  ): Promise<PackedUserOperation> {
    const newKey = p256R1Key(hashToScalar('account-r1-sponsored', P256_N));
    const addKeyCall = encodeFunctionData({ abi: OxideAccountAbi, functionName: 'addAuthKey', args: [newKey, '0x'] });
    return buildSponsoredOp(account, paymaster, r1Scalar, signer, [{ target: account, value: 0n, data: addKeyCall }]);
  }

  test('deploys an account at its deterministic address and hands over to an r1 key', async () => {
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const predicted = await predictAccountAddress(publicClient, factory, bootstrap.address);
    const account = await deployAndUpgrade(factory, p256R1Key(hashToScalar('account-r1', P256_N)));

    expect(account.toLowerCase()).toBe(predicted.toLowerCase());
    // The RPC-free prediction must match the factory's CREATE2 rule exactly.
    expect(predictAccountAddressLocally(factory, bootstrap.address).toLowerCase()).toBe(predicted.toLowerCase());
    expect((await getBootstrapOwner(publicClient, account)).toLowerCase()).toBe(bootstrap.address.toLowerCase());
    expect(await isUpgraded(publicClient, account)).toBe(true);
    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
  });

  test('drives a UserOp through the EntryPoint to rotate in a new r1 key', async () => {
    await deployCanonicalEntryPoint();
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndUpgrade(factory, p256R1Key(r1Scalar));

    // Fund the account so it can pay the EntryPoint prefund out of its own balance.
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value: parseEther('1') } as any),
    });

    // UserOp callData: the account calls itself to append a second r1 key (allowed via execute as self).
    const newKey = p256R1Key(hashToScalar('account-r1-backup', P256_N));
    const addKeyCall = encodeFunctionData({ abi: OxideAccountAbi, functionName: 'addAuthKey', args: [newKey, '0x'] });
    const callData = encodeExecuteBatch([{ target: account, value: 0n, data: addKeyCall }]);

    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT, account);
    const userOp = buildUserOp({ sender: account, nonce, callData });
    userOp.signature = encodeUserOpSignature(
      0n,
      webAuthnSign(r1Scalar, await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT, userOp)),
    );

    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address, {
      waitForReceipt: true,
    });

    expect((await getAuthKeys(publicClient, account)).length).toBe(2);
  });

  test('sponsors a UserOp via a verifying paymaster while the account holds no balance', async () => {
    await deployCanonicalEntryPoint();
    const factory = await deployOxideAccountFactory(deployerWallet, publicClient);
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndUpgrade(factory, p256R1Key(r1Scalar));
    const paymaster = await deployFundedPaymaster();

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
    const r1Scalar = hashToScalar('account-r1', P256_N);
    const account = await deployAndUpgrade(factory, p256R1Key(r1Scalar));
    const paymaster = await deployFundedPaymaster();

    // Fund the account with the value it will move; the paymaster (not the account) pays the gas.
    const recipient = privateKeyToAccount(`0x${'11'.repeat(32)}`).address;
    const value = parseEther('0.5');
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value } as any),
    });
    expect(await publicClient.getBalance({ address: recipient })).toBe(0n);

    // The r1 key authorizes an arbitrary value transfer to a third party, sponsored and relayed.
    const userOp = await buildSponsoredOp(account, paymaster, r1Scalar, sponsor, [
      { target: recipient, value, data: '0x' },
    ]);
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
    const account = await deployAndUpgrade(factory, p256R1Key(r1Scalar));
    const paymaster = await deployFundedPaymaster();

    // The paymaster hash is signed by the deployer, not the trusted sponsor.
    const userOp = await buildSponsoredAddKeyOp(account, paymaster, r1Scalar, deployer);

    await expect(
      handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT, [userOp], deployer.address),
    ).rejects.toThrow();
  });
});
