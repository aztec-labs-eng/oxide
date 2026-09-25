import { startAnvil } from '@aztec/ethereum/test';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';

import {
  CANONICAL_ENTRY_POINT_V08,
  type PackedUserOperation,
  type SwapEscrowArgs,
  SwapEscrowFactoryAbi,
  SwapRoute,
  TestERC20Abi,
  TestERC20Bytecode,
  accountPersonalSignHash,
  buildUserOp,
  deployAccount,
  deployContract,
  deployOxideAccountFactory,
  deploySwapEscrowFactory,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  encodeSwapEscrowRecoverERC20,
  encodeSwapEscrowRecoverETH,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  handleOps,
  predictSwapEscrowAddressLocally,
  signK1UserOpHash,
  swapEscrowERC20RecoveryDigest,
  swapEscrowETHRecoveryDigest,
} from '@oxide/l1-contracts';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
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
  toBytes,
  toHex,
} from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { deployCanonicalEntryPoint } from './test_utils/l1/entry_point.js';
import { P256_N, hashToScalar, privateR1KeyToPublicKey, webAuthnSign } from './utils.js';

const DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const BOOTSTRAP_PRIVATE_KEY = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';

const FUNDED_AMOUNT = 1_000n;
const ETH_AMOUNT = parseEther('0.5');
const RECOVERY_WINDOW = 3600n;

const ERC20_RECOVERY_TARGET: Address = '0x2222222222222222222222222222222222222222';
const ETH_RECOVERY_TARGET: Address = '0x4444444444444444444444444444444444444444';
const L1_RECIPIENT: Address = '0x5555555555555555555555555555555555555555';

describe('swap escrow recovery', () => {
  let rpcUrl: string;
  let stopAnvil: () => Promise<void>;

  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let chainId: bigint;

  let account: Address;
  let swapEscrowFactory: Address;
  let dai: Address;

  const r1Scalar = hashToScalar('swap-escrow-recovery-r1', P256_N);
  const recoverySalt = Fr.random();

  beforeAll(async () => {
    ({ rpcUrl, stop: stopAnvil } = await startAnvil({ port: 0, hardfork: 'osaka' }));

    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    publicClient = createPublicClient({ chain: foundry, transport: http(rpcUrl), ccipRead: false });
    deployerWallet = createWalletClient({ account: deployer, chain: foundry, transport: http(rpcUrl) });
    chainId = BigInt(await publicClient.getChainId());

    await deployCanonicalEntryPoint(deployerWallet, publicClient);
    const accountFactory = await deployOxideAccountFactory(deployerWallet, publicClient);
    ({ account } = await deployAccount(deployerWallet, publicClient, accountFactory, bootstrap.address, {
      waitForReceipt: true,
    }));
    // The account pays for its own install op, so it needs a balance before the EntryPoint runs it.
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({ to: account, value: parseEther('1') } as never),
    });
    await installR1Key();

    dai = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Mock DAI',
      'mDAI',
      deployer.address,
    ]);
    // Recovery never swaps, so the route contracts only have to exist: the escrow constructor checks that the feed
    // has code, and the other addresses are only stored.
    const placeholder = `0x${'ee'.repeat(20)}` as Address;
    swapEscrowFactory = await deploySwapEscrowFactory(deployerWallet, publicClient, {
      dai,
      usdc: placeholder,
      usdt: placeholder,
      weth: placeholder,
      router: placeholder,
      threePool: placeholder,
      ethUsdFeed: dai,
    });
  });

  afterAll(async () => {
    await stopAnvil?.();
  });

  it('recovers an ERC20 with a passkey signature', async () => {
    const escrow = await deployEscrow('recovery-erc20');
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({
        address: dai,
        abi: TestERC20Abi,
        functionName: 'mint',
        args: [escrow, FUNDED_AMOUNT],
        account: deployer,
        chain: foundry,
      }),
    });
    const nonce = keccak256(toBytes('recovery-erc20-nonce'));
    const deadline = await recoveryDeadline();

    const digest = swapEscrowERC20RecoveryDigest(escrow, chainId, ERC20_RECOVERY_TARGET, dai, nonce, deadline);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({
        account: deployer,
        chain: foundry,
        to: escrow,
        data: encodeSwapEscrowRecoverERC20({
          recoverySalt: recoverySalt.toString(),
          account,
          signature: passkeySignature(accountPersonalSignHash(account, Number(chainId), digest)),
          target: ERC20_RECOVERY_TARGET,
          token: dai,
          nonce,
          deadline,
        }),
      }),
    });
    expect(receipt.status).toBe('success');

    expect(await daiBalanceOf(ERC20_RECOVERY_TARGET)).toBe(FUNDED_AMOUNT);
    expect(await daiBalanceOf(escrow)).toBe(0n);
  });

  it('recovers ETH with a passkey signature', async () => {
    const escrow = await deployEscrow('recovery-eth');
    // The escrow has no `receive`, so the only way to give it a balance is to set it directly.
    await deployerWallet.request({
      method: 'anvil_setBalance' as never,
      params: [escrow, toHex(ETH_AMOUNT)] as never,
    });
    const nonce = keccak256(toBytes('recovery-eth-nonce'));
    const deadline = await recoveryDeadline();

    const digest = swapEscrowETHRecoveryDigest(escrow, chainId, ETH_RECOVERY_TARGET, nonce, deadline);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({
        account: deployer,
        chain: foundry,
        to: escrow,
        data: encodeSwapEscrowRecoverETH({
          recoverySalt: recoverySalt.toString(),
          account,
          signature: passkeySignature(accountPersonalSignHash(account, Number(chainId), digest)),
          target: ETH_RECOVERY_TARGET,
          nonce,
          deadline,
        }),
      }),
    });
    expect(receipt.status).toBe('success');

    expect(await publicClient.getBalance({ address: ETH_RECOVERY_TARGET })).toBe(ETH_AMOUNT);
    expect(await publicClient.getBalance({ address: escrow })).toBe(0n);
  });

  async function installR1Key(): Promise<void> {
    const nonce = await getAccountNonce(publicClient, CANONICAL_ENTRY_POINT_V08, account);
    const userOp: PackedUserOperation = buildUserOp({
      sender: account,
      nonce,
      callData: encodeExecuteBatch([
        { target: account, value: 0n, data: encodeAddAuthKey(privateR1KeyToPublicKey(r1Scalar), '0x') },
      ]),
    });
    userOp.signature = await signK1UserOpHash(
      bootstrap,
      await getUserOpHash(publicClient, CANONICAL_ENTRY_POINT_V08, userOp),
    );
    await handleOps(deployerWallet, publicClient, CANONICAL_ENTRY_POINT_V08, [userOp], deployer.address, {
      waitForReceipt: true,
    });
    expect((await getAuthKeys(publicClient, account)).length).toBe(1);
  }

  async function deployEscrow(label: string): Promise<Address> {
    const args: SwapEscrowArgs = {
      route: SwapRoute.USDC,
      recipient: L1_RECIPIENT,
      recoveryCommitment: deriveRecoveryCommitment(recoverySalt, EthAddress.fromString(account)).toString(),
      relayerTip: 1n,
      nonce: keccak256(toBytes(label)),
    };
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({
        address: swapEscrowFactory,
        abi: SwapEscrowFactoryAbi,
        functionName: 'deploy',
        args: [{ ...args, route: args.route as number }],
        account: deployer,
        chain: foundry,
      }),
    });
    return predictSwapEscrowAddressLocally(swapEscrowFactory, args);
  }

  async function recoveryDeadline(): Promise<bigint> {
    return (await publicClient.getBlock()).timestamp + RECOVERY_WINDOW;
  }

  function daiBalanceOf(holder: Address): Promise<bigint> {
    return publicClient.readContract({
      address: dai,
      abi: TestERC20Abi,
      functionName: 'balanceOf',
      args: [holder],
    }) as Promise<bigint>;
  }

  function passkeySignature(challenge: Hex): Hex {
    return encodeR1UserOpSignature(0n, webAuthnSign(r1Scalar, challenge));
  }
});
