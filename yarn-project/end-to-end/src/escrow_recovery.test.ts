import { Fr } from '@aztec-labs/foundation/curves/bn254';
import { EthAddress } from '@aztec-labs/foundation/eth-address';

import {
  type SwapEscrowArgs,
  SwapEscrowFactoryAbi,
  SwapRoute,
  TestERC20Abi,
  TestERC20Bytecode,
  accountPersonalSignHash,
  deployContract,
  deploySwapEscrowFactory,
  encodeEscrowRecoverERC20,
  encodeEscrowRecoverETH,
  escrowERC20RecoveryDigest,
  escrowETHRecoveryDigest,
  predictSwapEscrowAddressLocally,
} from '@oxide/l1-contracts';
import { deriveRecoveryCommitment } from '@oxide/oxide-lib/sipa_recovery.js';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { type Address, type PublicClient, type WalletClient, keccak256, parseEther, toBytes, toHex } from 'viem';
import { type PrivateKeyAccount, privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

import { type L1Chain, startL1Chain } from './test_utils/l1/chain.js';
import {
  BOOTSTRAP_PRIVATE_KEY,
  DEPLOYER_PRIVATE_KEY,
  deployPasskeyAccount,
  passkeySignature,
} from './test_utils/l1/smart_account.js';
import { P256_N, hashToScalar } from './utils.js';

const FUNDED_AMOUNT = 1_000n;
const ETH_AMOUNT = parseEther('0.5');
const RECOVERY_WINDOW = 3600n;

const ERC20_RECOVERY_TARGET: Address = '0x2222222222222222222222222222222222222222';
const ETH_RECOVERY_TARGET: Address = '0x4444444444444444444444444444444444444444';
const L1_RECIPIENT: Address = '0x5555555555555555555555555555555555555555';

// Recovery is `EscrowBase` code, so the swap escrow stands in for every escrow.
// TODO(OX-1991): Use a bridge escrow here when the swap escrow goes.
describe('escrow recovery', () => {
  let chain: L1Chain;

  let deployer: PrivateKeyAccount;
  let bootstrap: PrivateKeyAccount;
  let publicClient: PublicClient;
  let deployerWallet: WalletClient;
  let chainId: bigint;

  let account: Address;
  let swapEscrowFactoryV2: Address;
  let dai: Address;

  const r1Scalar = hashToScalar('escrow-recovery-r1', P256_N);
  const recoverySalt = Fr.random();

  beforeAll(async () => {
    chain = await startL1Chain({ hardfork: 'osaka' });
    ({ publicClient, chainId } = chain);
    deployer = privateKeyToAccount(DEPLOYER_PRIVATE_KEY);
    bootstrap = privateKeyToAccount(BOOTSTRAP_PRIVATE_KEY);
    deployerWallet = chain.walletFor(deployer);
    account = await deployPasskeyAccount(chain, { deployer, bootstrap, r1Scalar });

    dai = await deployContract(deployerWallet, publicClient, TestERC20Abi, TestERC20Bytecode, [
      'Mock DAI',
      'mDAI',
      deployer.address,
    ]);
    // Recovery never swaps, so the route contracts only have to exist: the escrow constructor checks that the feed
    // has code, and the other addresses are only stored.
    const placeholder = `0x${'ee'.repeat(20)}` as Address;
    swapEscrowFactoryV2 = await deploySwapEscrowFactory(deployerWallet, publicClient, {
      dai,
      usdc: placeholder,
      usdt: placeholder,
      weth: placeholder,
      router: placeholder,
      threePool: placeholder,
      ethUsdFeed: dai,
      daiWethPair: placeholder,
    });
  });

  afterAll(async () => {
    await chain?.stop();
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

    const digest = escrowERC20RecoveryDigest(escrow, chainId, ERC20_RECOVERY_TARGET, dai, nonce, deadline);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({
        account: deployer,
        chain: foundry,
        to: escrow,
        data: encodeEscrowRecoverERC20({
          recoverySalt: recoverySalt.toString(),
          account,
          signature: passkeySignature(r1Scalar, accountPersonalSignHash(account, Number(chainId), digest)),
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
    // The escrow takes ETH only from WETH, so the test sets its balance directly.
    await deployerWallet.request({
      method: 'anvil_setBalance' as never,
      params: [escrow, toHex(ETH_AMOUNT)] as never,
    });
    const nonce = keccak256(toBytes('recovery-eth-nonce'));
    const deadline = await recoveryDeadline();

    const digest = escrowETHRecoveryDigest(escrow, chainId, ETH_RECOVERY_TARGET, nonce, deadline);
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.sendTransaction({
        account: deployer,
        chain: foundry,
        to: escrow,
        data: encodeEscrowRecoverETH({
          recoverySalt: recoverySalt.toString(),
          account,
          signature: passkeySignature(r1Scalar, accountPersonalSignHash(account, Number(chainId), digest)),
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

  async function deployEscrow(label: string): Promise<Address> {
    const args: SwapEscrowArgs = {
      route: SwapRoute.USDC,
      recipient: L1_RECIPIENT,
      daiForGas: 0n,
      minEthForGas: 0n,
      recoveryCommitment: deriveRecoveryCommitment(recoverySalt, EthAddress.fromString(account)).toString(),
      relayerTip: 1n,
      nonce: keccak256(toBytes(label)),
    };
    await publicClient.waitForTransactionReceipt({
      hash: await deployerWallet.writeContract({
        address: swapEscrowFactoryV2,
        abi: SwapEscrowFactoryAbi,
        functionName: 'deploy',
        args: [{ ...args, route: args.route as number }],
        account: deployer,
        chain: foundry,
      }),
    });
    return predictSwapEscrowAddressLocally(swapEscrowFactoryV2, args);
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
});
