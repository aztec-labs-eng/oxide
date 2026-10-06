import {
  EntryPointAbi,
  type PackedUserOperation,
  buildUserOp,
  depositToEntryPoint,
  getAccountNonce,
  getEntryPointDeposit,
  getUserOpHash,
  handleOps,
} from '@oxide/l1-contracts';

import {
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  hexToBigInt,
  parseEventLogs,
  slice,
} from 'viem';

/**
 * Runs `callData` as a UserOp from `account`, deploying it first when `initCode` is given. The op pays its own gas
 * from the account's EntryPoint deposit: `bundler` tops that deposit up to the op's required prefund, submits the op
 * through `handleOps`, and takes the gas refund. Returns the L1 tx hash the op landed in.
 */
export async function fundSignAndBundle(
  bundler: WalletClient<Transport, Chain, Account>,
  publicClient: PublicClient,
  entryPoint: Address,
  account: Address,
  callData: Hex,
  signUserOp: (userOpHash: Hex) => Hex | Promise<Hex>,
  initCode?: Hex,
): Promise<Hex> {
  const nonce = await getAccountNonce(publicClient, entryPoint, account);
  const fees = await publicClient.estimateFeesPerGas();
  // Twice the estimated fee cap keeps the op valid while the base fee moves; the EntryPoint refunds the unused prefund
  // to the account's deposit.
  const userOp = buildUserOp({
    sender: account,
    nonce,
    callData,
    initCode,
    gas: { maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas },
  });

  const shortfall = requiredPrefund(userOp) - (await getEntryPointDeposit(publicClient, entryPoint, account));
  if (shortfall > 0n) {
    await depositToEntryPoint(bundler, publicClient, entryPoint, account, shortfall, { waitForReceipt: true });
  }

  const userOpHash = await getUserOpHash(publicClient, entryPoint, userOp);
  userOp.signature = await signUserOp(userOpHash);
  const { txHash, receipt } = await handleOps(bundler, publicClient, entryPoint, [userOp], bundler.account.address, {
    waitForReceipt: true,
  });
  // The EntryPoint swallows execution reverts, so the tx status alone cannot tell; the op's outcome is in its event.
  const events = parseEventLogs({ abi: EntryPointAbi, eventName: 'UserOperationEvent', logs: receipt!.logs });
  const event = events.find(e => e.args.userOpHash.toLowerCase() === userOpHash.toLowerCase());
  if (!event?.args.success) {
    throw new Error(`userOp ${userOpHash} reverted (tx ${txHash}).`);
  }
  return txHash;
}

/** EntryPoint v0.8 `_getRequiredPrefund` for an op without a paymaster. */
function requiredPrefund(op: PackedUserOperation): bigint {
  const verificationGasLimit = hexToBigInt(slice(op.accountGasLimits, 0, 16));
  const callGasLimit = hexToBigInt(slice(op.accountGasLimits, 16, 32));
  const maxFeePerGas = hexToBigInt(slice(op.gasFees, 16, 32));
  return (verificationGasLimit + callGasLimit + op.preVerificationGas) * maxFeePerGas;
}

export function requireRollupVersion(): bigint {
  const v = process.env.ROLLUP_VERSION;
  if (!v) {
    throw new Error('ROLLUP_VERSION is not set (add it to scripts/.env) — it binds the record to the rollup.');
  }
  return BigInt(v);
}
