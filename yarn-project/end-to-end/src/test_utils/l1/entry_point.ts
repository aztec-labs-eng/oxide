import { CANONICAL_ENTRY_POINT_V08, EntryPointAbi, deployEntryPoint } from '@oxide/l1-contracts';

import type { Address, PublicClient, WalletClient } from 'viem';

/**
 * Deploys the EntryPoint and relocates its runtime to the canonical address the account expects. The EntryPoint's
 * SenderCreator (which runs `initCode`) only accepts calls from the EntryPoint address baked into it at construction,
 * so that immutable is patched to the canonical address too.
 */
export async function deployCanonicalEntryPoint(walletClient: WalletClient, publicClient: PublicClient): Promise<void> {
  const deployed = await deployEntryPoint(walletClient, publicClient);
  const runtime = await publicClient.getCode({ address: deployed });
  await walletClient.request({ method: 'anvil_setCode' as any, params: [CANONICAL_ENTRY_POINT_V08, runtime] as any });

  const senderCreator = (await publicClient.readContract({
    address: deployed,
    abi: EntryPointAbi,
    functionName: 'senderCreator',
  } as any)) as Address;
  const scRuntime = (await publicClient.getCode({ address: senderCreator }))!;
  const patched = scRuntime
    .split(deployed.slice(2).toLowerCase())
    .join(CANONICAL_ENTRY_POINT_V08.slice(2).toLowerCase());
  await walletClient.request({ method: 'anvil_setCode' as any, params: [senderCreator, patched] as any });
}
