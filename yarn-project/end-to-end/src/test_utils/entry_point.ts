import { ENTRY_POINT_V08, EntryPointAbi, deployEntryPoint } from '@oxide/l1-contracts';

import type { Address, PublicClient, WalletClient } from 'viem';

/**
 * Puts the ERC-4337 v0.8 EntryPoint at its canonical address on an anvil chain. `OxideAccount.entryPoint()` and
 * `RegistrationController`'s binding write both hardcode that address, and it is the EIP-712 `verifyingContract`
 * every `userOpHash` is bound to, so a chain without it there cannot validate a single op.
 *
 * The EntryPoint is deployed normally and its runtime relocated. Its SenderCreator (which runs `initCode`) only
 * accepts calls from the EntryPoint address baked into it at construction, so that immutable is patched over too.
 */
export async function deployCanonicalEntryPoint(
  walletClient: WalletClient,
  publicClient: PublicClient,
): Promise<void> {
  const deployed = await deployEntryPoint(walletClient, publicClient);
  const runtime = await publicClient.getCode({ address: deployed });
  await publicClient.request({ method: 'anvil_setCode' as any, params: [ENTRY_POINT_V08, runtime] as any });

  const senderCreator = (await publicClient.readContract({
    address: deployed,
    abi: EntryPointAbi,
    functionName: 'senderCreator',
  } as any)) as Address;
  const scRuntime = (await publicClient.getCode({ address: senderCreator }))!;
  const patched = scRuntime.split(deployed.slice(2).toLowerCase()).join(ENTRY_POINT_V08.slice(2).toLowerCase());
  await publicClient.request({ method: 'anvil_setCode' as any, params: [senderCreator, patched] as any });
}
