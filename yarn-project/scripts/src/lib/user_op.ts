import {
  type PackedUserOperation,
  buildUserOp,
  bytes32Schema,
  getAccountNonce,
  getUserOpHash,
  packedUserOperationSchema,
  userOpToJson,
} from '@oxide/l1-contracts';

import type { Address, Hex, PublicClient } from 'viem';
import { z } from 'zod';

// The op fields a sponsorship fixes; the account signs over all of them (Pimlico mode re-prices the gas ones).
const sponsorshipSchema = packedUserOperationSchema.pick({
  accountGasLimits: true,
  preVerificationGas: true,
  gasFees: true,
  paymasterAndData: true,
});
const bundleSchema = z.object({ userOpHash: bytes32Schema });
const receiptSchema = z.object({ receipt: z.object({ txHash: bytes32Schema, success: z.boolean() }).nullable() });

const RECEIPT_POLL_MS = 2_000;
const RECEIPT_TIMEOUT_MS = 180_000;

/**
 * Runs `callData` as a sponsored UserOp from `account`, deploying it first when `initCode` is given.
 * `dummySignature` must match the shape of what `signUserOp` will produce — sponsorship estimates gas by
 * simulating with it. Returns the L1 tx hash the op landed in.
 */
export async function sponsorSignAndBundle(
  base: string,
  publicClient: PublicClient,
  entryPoint: Address,
  account: Address,
  callData: Hex,
  dummySignature: Hex,
  signUserOp: (userOpHash: Hex) => Hex | Promise<Hex>,
  initCode?: Hex,
): Promise<Hex> {
  const nonce = await getAccountNonce(publicClient, entryPoint, account);
  const userOp = buildUserOp({ sender: account, nonce, callData, initCode, signature: dummySignature });

  const sponsorship = sponsorshipSchema.parse(
    await postJson(`${base}/paymaster/sponsor`, { userOp: userOpToJson(userOp) }),
  );
  const sponsoredOp: PackedUserOperation = { ...userOp, ...sponsorship };
  sponsoredOp.signature = await signUserOp(await getUserOpHash(publicClient, entryPoint, sponsoredOp));

  const { userOpHash } = bundleSchema.parse(
    await postJson(`${base}/bundler/bundle`, { userOp: userOpToJson(sponsoredOp) }),
  );
  const receipt = await waitForUserOpReceipt(base, userOpHash);
  if (!receipt.success) {
    throw new Error(`userOp ${userOpHash} reverted (tx ${receipt.txHash}).`);
  }
  // The bundler reports the op mined from its own node's view, so we check again.
  await publicClient.waitForTransactionReceipt({ hash: receipt.txHash, timeout: RECEIPT_TIMEOUT_MS });
  return receipt.txHash;
}

/** Polls the bundler until the op lands. */
async function waitForUserOpReceipt(base: string, userOpHash: Hex): Promise<{ txHash: Hex; success: boolean }> {
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const { receipt } = receiptSchema.parse(await postJson(`${base}/bundler/receipt`, { userOpHash }));
    if (receipt) {
      return receipt;
    }
    await new Promise(resolve => setTimeout(resolve, RECEIPT_POLL_MS));
  }
  throw new Error(`userOp ${userOpHash} not included within ${RECEIPT_TIMEOUT_MS / 1000}s.`);
}

export function requireRollupVersion(): bigint {
  const v = process.env.ROLLUP_VERSION;
  if (!v) {
    throw new Error('ROLLUP_VERSION is not set (add it to scripts/.env) — it binds the record to the rollup.');
  }
  return BigInt(v);
}

export async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`GET ${url} → ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

export async function postJson(url: string, body: unknown): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`POST ${url} → ${res.status}: ${await res.text()}`);
  }
  return res.json();
}
