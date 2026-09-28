import {
  CANONICAL_ENTRY_POINT_V08,
  type PackedUserOperation,
  buildUserOp,
  deployAccount,
  deployOxideAccountFactory,
  encodeAddAuthKey,
  encodeExecuteBatch,
  encodeR1UserOpSignature,
  getAccountNonce,
  getAuthKeys,
  getUserOpHash,
  handleOps,
  signK1UserOpHash,
} from '@oxide/l1-contracts';

import { expect } from '@jest/globals';
import { type Address, type Hex, parseEther } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

import { privateR1KeyToPublicKey, webAuthnSign } from '../../utils.js';
import type { L1Chain } from './chain.js';
import { deployCanonicalEntryPoint } from './entry_point.js';

/** Anvil account #0. It deploys the contracts and bundles the UserOps. */
export const DEPLOYER_PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
/** Anvil account #4. Its secp256k1 key bootstraps a new Oxide account. */
export const BOOTSTRAP_PRIVATE_KEY = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';

/** A UserOp signature for key index 0: a WebAuthn assertion of `challenge` by the P256 key `r1Scalar`. */
export function passkeySignature(r1Scalar: bigint, challenge: Hex): Hex {
  return encodeR1UserOpSignature(0n, webAuthnSign(r1Scalar, challenge));
}

/**
 * Deploys the canonical EntryPoint and an Oxide account that `bootstrap` controls, gives the account 1 ETH, and
 * installs the P256 key `r1Scalar` as its key index 0. The account pays for its own install UserOp.
 */
export async function deployPasskeyAccount(
  chain: L1Chain,
  { deployer, bootstrap, r1Scalar }: { deployer: PrivateKeyAccount; bootstrap: PrivateKeyAccount; r1Scalar: bigint },
): Promise<Address> {
  const { publicClient } = chain;
  const deployerWallet = chain.walletFor(deployer);
  await deployCanonicalEntryPoint(deployerWallet, publicClient);
  const accountFactory = await deployOxideAccountFactory(deployerWallet, publicClient);
  const { account } = await deployAccount(deployerWallet, publicClient, accountFactory, bootstrap.address, {
    waitForReceipt: true,
  });
  await publicClient.waitForTransactionReceipt({
    hash: await deployerWallet.sendTransaction({ to: account, value: parseEther('1') } as never),
  });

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
  return account;
}
