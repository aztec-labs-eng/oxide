import { createPublicClient, http } from 'viem';

/**
 * The L1 balance reads the deploy steps declare as preconditions. Zero is the only ETH threshold worth
 * asserting: what a broadcast costs depends on the gas price at the time, so any figure above it invents a
 * limit the step does not have.
 */

export const ERC20_BALANCE_OF_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

/** True when `address` holds no ETH on the chain behind `rpcUrl`. */
export async function isUnfunded(rpcUrl: string, address: string): Promise<boolean> {
  const balance = await createPublicClient({ transport: http(rpcUrl) }).getBalance({
    address: address as `0x${string}`,
  });
  return balance === 0n;
}

/** `holder`'s balance of an ERC20, read through a plain RPC url rather than a wallet client. */
export async function erc20Balance(rpcUrl: string, token: string, holder: string): Promise<bigint> {
  return (await createPublicClient({ transport: http(rpcUrl) }).readContract({
    address: token as `0x${string}`,
    abi: ERC20_BALANCE_OF_ABI,
    functionName: 'balanceOf',
    args: [holder as `0x${string}`],
  })) as bigint;
}
