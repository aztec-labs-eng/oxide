import {
  SwapEscrowAbi,
  type SwapEscrowArgs,
  SwapEscrowFactoryAbi,
  predictSwapEscrowAddress,
  predictSwapEscrowAddressLocally,
} from '@oxide/l1-contracts/swap_on_withdraw.js';

import { type Address, type PublicClient, isAddress, zeroAddress, zeroHash } from 'viem';

/** Check the contract interfaces and clone addresses that swap clients use before publishing a factory. */
export async function assertSwapFactoryCompatible(
  client: PublicClient,
  factory: Address,
  token: Address,
): Promise<void> {
  try {
    const requireAddress = (address: Address, field: string) => {
      if (!isAddress(address, { strict: false }) || address === zeroAddress) {
        throw new Error(`${field} is not a nonzero address`);
      }
    };
    const requireEqual = (actual: Address, expected: Address, field: string) => {
      if (actual.toLowerCase() !== expected.toLowerCase()) {
        throw new Error(`${field}: expected ${expected}, got ${actual}`);
      }
    };
    const requireCode = async (address: Address, field: string) => {
      const code = await client.getCode({ address });
      if (!code || code === '0x') {
        throw new Error(`${field} has no code at ${address}`);
      }
    };
    requireAddress(factory, 'factory');
    await requireCode(factory, 'factory');
    const implementation = await client.readContract({
      address: factory,
      abi: SwapEscrowFactoryAbi,
      functionName: 'IMPLEMENTATION',
    });
    requireAddress(implementation, 'IMPLEMENTATION');
    await requireCode(implementation, 'IMPLEMENTATION');
    const dai = await client.readContract({ address: factory, abi: SwapEscrowFactoryAbi, functionName: 'DAI' });
    requireEqual(dai, token, 'factory.DAI');
    for (const field of [
      'FACTORY',
      'DAI',
      'ETH_USD_FEED',
      'THREE_POOL',
      'USDC',
      'USDT',
      'WETH',
      'UNISWAP_UNIVERSAL_ROUTER',
    ] as const) {
      const value = await client.readContract({ address: implementation, abi: SwapEscrowAbi, functionName: field });
      requireAddress(value, field);
      if (field === 'FACTORY') {
        requireEqual(value, factory, field);
      }
      if (field === 'DAI') {
        requireEqual(value, token, field);
      }
    }
    // No escrow is deployed. The read checks the current tuple ABI, including recoveryAddress.
    const args: SwapEscrowArgs = {
      route: 0,
      recipient: factory,
      recoveryAddress: token,
      relayerTip: 1n,
      nonce: zeroHash,
    };
    const predicted = await predictSwapEscrowAddress(client, factory, args);
    requireEqual(predicted, predictSwapEscrowAddressLocally(factory, args), 'predictEscrowAddress');
  } catch (cause) {
    throw new Error(
      `Swap factory ${factory} is incompatible or could not be verified: ${cause instanceof Error ? cause.message : String(cause)}. ` +
        'Check the L1 RPC and deploy the matching script/DeploySwapOnWithdraw.s.sol; replace the seeded factory before 05-manifest.',
      { cause },
    );
  }
}
