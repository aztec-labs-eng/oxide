import { createPublicClient, http } from 'viem';

export const ERC20_BALANCE_OF_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

export async function isUnfunded(rpcUrl: string, address: string): Promise<boolean> {
  const balance = await createPublicClient({ transport: http(rpcUrl) }).getBalance({
    address: address as `0x${string}`,
  });
  return balance === 0n;
}

export async function erc20Balance(rpcUrl: string, token: string, holder: string): Promise<bigint> {
  return (await createPublicClient({ transport: http(rpcUrl) }).readContract({
    address: token as `0x${string}`,
    abi: ERC20_BALANCE_OF_ABI,
    functionName: 'balanceOf',
    args: [holder as `0x${string}`],
  })) as bigint;
}
