import { type Address, type Hex, type PublicClient, type WalletClient, concatHex, pad, toHex } from 'viem';

import { EntryPointAbi } from './artifacts.js';

/// EntryPoint v0.8 `PackedUserOperation`.
export type PackedUserOperation = {
  sender: Address;
  nonce: bigint;
  initCode: Hex;
  callData: Hex;
  accountGasLimits: Hex;
  preVerificationGas: bigint;
  gasFees: Hex;
  paymasterAndData: Hex;
  signature: Hex;
};

export type UserOpGas = {
  verificationGasLimit?: bigint;
  callGasLimit?: bigint;
  preVerificationGas?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
};

/// Packs two 128-bit values into a single bytes32 (hi in the high 16 bytes, lo in the low 16).
function packHiLo(hi: bigint, lo: bigint): Hex {
  return concatHex([pad(toHex(hi), { size: 16 }), pad(toHex(lo), { size: 16 })]);
}

/// Builds a `PackedUserOperation` with an empty signature, ready to hash and sign. Gas limits default
/// to measured costs plus headroom: WebAuthn/P-256 validation via the EIP-7951 precompile is ~20k, so
/// 150k covers it with prefund-transfer and EntryPoint overhead. Pass `paymasterAndData` to have a
/// paymaster sponsor the op instead of the account paying from its own balance/deposit.
export function buildUserOp(params: {
  sender: Address;
  nonce: bigint;
  callData: Hex;
  gas?: UserOpGas;
  paymasterAndData?: Hex;
}): PackedUserOperation {
  const gas = params.gas ?? {};
  const verificationGasLimit = gas.verificationGasLimit ?? 150_000n;
  const callGasLimit = gas.callGasLimit ?? 300_000n;
  const maxPriorityFeePerGas = gas.maxPriorityFeePerGas ?? 1_000_000_000n;
  const maxFeePerGas = gas.maxFeePerGas ?? 2_000_000_000n;
  return {
    sender: params.sender,
    nonce: params.nonce,
    initCode: '0x',
    callData: params.callData,
    accountGasLimits: packHiLo(verificationGasLimit, callGasLimit),
    preVerificationGas: gas.preVerificationGas ?? 200_000n,
    gasFees: packHiLo(maxPriorityFeePerGas, maxFeePerGas),
    paymasterAndData: params.paymasterAndData ?? '0x',
    signature: '0x',
  };
}

/// The account's next nonce in the canonical (key 0) sequence.
export async function getAccountNonce(
  publicClient: PublicClient,
  entryPoint: Address,
  account: Address,
): Promise<bigint> {
  return (await publicClient.readContract({
    address: entryPoint,
    abi: EntryPointAbi,
    functionName: 'getNonce',
    args: [account, 0n],
  } as any)) as bigint;
}

/// The EntryPoint's hash of `userOp` — the value the account's r1 key signs over (the WebAuthn challenge).
export async function getUserOpHash(
  publicClient: PublicClient,
  entryPoint: Address,
  userOp: PackedUserOperation,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: entryPoint,
    abi: EntryPointAbi,
    functionName: 'getUserOpHash',
    args: [userOp],
  } as any)) as Hex;
}

/// Submits user operations through the EntryPoint, paying any prefund from the accounts' balances and
/// refunding gas to `beneficiary`. This is the relayer/bundler step.
export async function handleOps(
  walletClient: WalletClient,
  publicClient: PublicClient,
  entryPoint: Address,
  ops: PackedUserOperation[],
  beneficiary: Address,
): Promise<void> {
  const hash = await walletClient.writeContract({
    address: entryPoint,
    abi: EntryPointAbi,
    functionName: 'handleOps',
    args: [ops, beneficiary],
  } as any);
  await publicClient.waitForTransactionReceipt({ hash });
}
