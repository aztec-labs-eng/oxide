import { NO_FROM } from '@aztec/aztec.js/account';
import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { L1FeeJuicePortalManager } from '@aztec/aztec.js/ethereum';
import { FeeJuicePaymentMethodWithClaim } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { type AccountManager, ContractInitializationStatus } from '@aztec/aztec.js/wallet';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { createLogger } from '@aztec/foundation/log';

import type { PasskeyTestEmbeddedWallet } from './passkey_test_account/index.js';

/**
 * Fee-juice provisioning. Every L2 tx oxide sends is paid from the sender's own fee-juice balance,
 * bridged from L1 — there is no sponsor. Crash-safe: the claim coordinates are persisted through a
 * {@link ClaimStore} right after the L1 bridge tx, so a crash before the claim resumes instead of
 * stranding funds. The deployer must already hold the fee asset (`mint=false`), preflight-checked
 * before broadcasting.
 */

/** Base units (18-dec). Overridable per version via the `fee-juice-bridge-amount` seed input. */
export const DEFAULT_FEE_JUICE_BRIDGE_AMOUNT = 10n ** 20n;
/** Balance under which a deploy re-run bridges to an account it has not deployed, or warns about a deployed one. */
export const DEFAULT_FEE_JUICE_MIN_BALANCE = 50n * 10n ** 18n;
/** Ad-hoc alias accounts (`alice`, `bob`, …) only pay for a handful of manual txs, never a fleet. */
export const ALIAS_FEE_JUICE_BRIDGE_AMOUNT = 10n ** 19n;
/** Balance under which an alias re-run bridges again. */
export const ALIAS_FEE_JUICE_MIN_BALANCE = 10n ** 19n;

/** A fee-juice bridge broadcast on L1 but not yet claimed on L2. */
export interface FeeJuicePendingClaim {
  /** Decimal string (bigint). */
  claimAmount: string;
  /** Hex-encoded Fr. */
  claimSecret: string;
  /** Hex-encoded message hash. */
  messageHash: string;
  /** Decimal string (bigint). */
  messageLeafIndex: string;
}

/**
 * Where a pending claim survives between the L1 bridge tx and the L2 claim. The claim secret is the
 * only spend path for bridged funds, so the store must outlive the process: version-scoped SSM for
 * the deploy roles ({@link VersionState.claimStore}), the local `.accounts/` file for ad-hoc aliases
 * ({@link accountStore.claimStore}). A store is bound to exactly one recipient — a claim's L1→L2
 * message names its recipient, so one account's crashed bridge must never be resumed as another's.
 */
export interface ClaimStore {
  /** Where the claim is kept, for logs. */
  readonly location: string;
  get(): Promise<FeeJuicePendingClaim | undefined>;
  set(claim: FeeJuicePendingClaim): Promise<void>;
  clear(): Promise<void>;
}

/** The pieces of a `ScriptContext` the funding helpers need. Requires `setupContext({ l1: true })`. */
export interface FundingContext {
  node: AztecNode;
  wallet: PasskeyTestEmbeddedWallet;
  l1Client: ExtendedViemWalletClient;
}

const ERC20_BALANCE_OF_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

/**
 * Ensure `recipient` can pay L2 fees: no-op at `minBalance` unless `topUp` is set, otherwise
 * resume-or-start a bridge and wait for the L1→L2 message. Returns the claim-and-pay method for the
 * recipient's next tx, or undefined when no claim is pending. The caller clears the store once that
 * tx has mined.
 */
export async function ensureFeeJuice(
  claims: ClaimStore,
  node: AztecNode,
  l1Client: ExtendedViemWalletClient,
  recipient: AztecAddress,
  opts: { minBalance?: bigint; bridgeAmount?: bigint; topUp?: boolean; timeoutSeconds?: number } = {},
): Promise<FeeJuicePaymentMethodWithClaim | undefined> {
  const minBalance = opts.minBalance ?? DEFAULT_FEE_JUICE_MIN_BALANCE;
  const bridgeAmount = opts.bridgeAmount ?? DEFAULT_FEE_JUICE_BRIDGE_AMOUNT;
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;

  const balance = await getFeeJuiceBalance(recipient, node);
  if (opts.topUp) {
    console.log(`Fee-juice balance of ${recipient.toString()} is ${balance}; topping up.`);
  } else if (balance >= minBalance) {
    console.log(`Fee-juice balance of ${recipient.toString()} is ${balance} (>= ${minBalance}) — no bridge needed.`);
    return undefined;
  }

  let pending = await claims.get();
  if (pending) {
    console.log(`Resuming pending fee-juice claim from ${claims.location}.`);
  } else {
    // Preflight the deployer's L1 fee-asset balance so a mid-deploy funding gap surfaces as a
    // pointed error before any broadcast.
    const info = await node.getNodeInfo();
    const feeAsset = info.l1ContractAddresses.feeJuiceAddress.toString() as `0x${string}`;
    const l1Balance = (await l1Client.readContract({
      address: feeAsset,
      abi: ERC20_BALANCE_OF_ABI,
      functionName: 'balanceOf',
      args: [l1Client.account.address],
    })) as bigint;
    if (l1Balance < bridgeAmount) {
      throw new Error(
        `deployer ${l1Client.account.address} holds ${l1Balance} of the L1 fee asset (${feeAsset}) but the ` +
          `bridge needs ${bridgeAmount}. Acquire the fee asset out of band, or lower the version's ` +
          `fee-juice-bridge-amount seed input.`,
      );
    }

    const portal = await L1FeeJuicePortalManager.new(node, l1Client, createLogger('deploy-fee-juice'));
    console.log(`Bridging ${bridgeAmount} fee juice from L1 to ${recipient.toString()} (mint=false)...`);
    const claim = await portal.bridgeTokensPublic(recipient, bridgeAmount, false);
    // Persist before anything else can fail: the claim secret is the only spend path for the
    // bridged funds.
    pending = {
      claimAmount: claim.claimAmount.toString(),
      claimSecret: claim.claimSecret.toString(),
      messageHash: claim.messageHash,
      messageLeafIndex: claim.messageLeafIndex.toString(),
    };
    await claims.set(pending);
    console.log(`Persisted pending claim to ${claims.location}.`);
  }

  console.log('Waiting for the fee-juice L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(node, Fr.fromHexString(pending.messageHash), { timeoutSeconds });

  return new FeeJuicePaymentMethodWithClaim(recipient, {
    claimAmount: BigInt(pending.claimAmount),
    claimSecret: Fr.fromHexString(pending.claimSecret),
    messageLeafIndex: BigInt(pending.messageLeafIndex),
  });
}

/** A version's configured bridge amount (`fee-juice-bridge-amount` seed input) or the default. Takes
 *  the state structurally so this module stays free of the SSM layer that imports its types. */
export async function feeJuiceBridgeAmount(state: {
  getFeeJuiceBridgeAmount(): Promise<string | undefined>;
}): Promise<bigint> {
  const raw = await state.getFeeJuiceBridgeAmount();
  return raw ? BigInt(raw) : DEFAULT_FEE_JUICE_BRIDGE_AMOUNT;
}

/**
 * Ensure `account` is deployed on the live rollup and holds enough fee juice to pay its own way.
 *
 * A persisted keypair does not imply the account contract is live: the `.accounts/` store and the SSM
 * cache hold key material, and a testnet reset redeploys the rollup while those caches survive. An
 * account deployed against the prior rollup is a stale handle — its constructor (which emits the
 * Schnorr signing-key note the entrypoint reads) never ran on the fresh rollup, so any tx from it
 * fails private execution with `Failed to get a note`. Gating on the live initialization status keeps
 * provisioning idempotent: bridge and deploy claim-and-pay when UNINITIALIZED, no-op when INITIALIZED.
 *
 * An initializerless account (the passkey test account) has no deployment tx and is never INITIALIZED. It counts as
 * deployed, and its fee-juice balance decides whether the bridge runs: below `minBalance` it gets funded, at or above
 * it is left alone. Aliases pass {@link ALIAS_FEE_JUICE_MIN_BALANCE}, because they get only
 * {@link ALIAS_FEE_JUICE_BRIDGE_AMOUNT}.
 *
 * An already-deployed account is only reported on, never re-funded, unless `topUp` is set: the deploy
 * path must not spend L1 funds on an account that is already working, and only warns below `minBalance`.
 * `ops:fund-l2-account` passes `topUp` to bridge `bridgeAmount` at any balance, or to resume a pending claim.
 */
export async function ensureAccountFunded(
  alias: string,
  account: AccountManager,
  ctx: FundingContext,
  claims: ClaimStore,
  opts: { bridgeAmount?: bigint; minBalance?: bigint; topUp?: boolean } = {},
): Promise<void> {
  const minBalance = opts.minBalance ?? DEFAULT_FEE_JUICE_MIN_BALANCE;
  const hasInitializer = await account.hasInitializer();
  const { initializationStatus } = await ctx.wallet.getContractMetadata(account.address);
  const deployed = !hasInitializer || initializationStatus === ContractInitializationStatus.INITIALIZED;

  if (deployed && !opts.topUp) {
    const balance = await getFeeJuiceBalance(account.address, ctx.node);
    if (hasInitializer || balance >= minBalance) {
      console.log(`  ${alias} already deployed (fee-juice balance ${balance}).`);
      if (balance < minBalance) {
        console.log(
          `  WARNING: balance is below ${minBalance} — top it up with ` +
            `\`yarn workspace @oxide/scripts ops:fund-l2-account\`, which bridges at any balance.`,
        );
      }
      return;
    }
    console.log(`  ${alias} is an initializerless account with fee-juice balance ${balance}; funding it.`);
  }

  const claimMethod = await ensureFeeJuice(claims, ctx.node, ctx.l1Client, account.address, {
    bridgeAmount: opts.bridgeAmount,
    minBalance,
    topUp: opts.topUp,
  });

  if (deployed) {
    if (!claimMethod) {
      return;
    }
    // Nothing to deploy, so the claim needs a carrier tx. The payment method's own payload is that
    // tx: a lone `claim_and_end_setup` call with the account itself as fee payer.
    console.log(`  ${alias} claiming bridged fee juice (real proof, ~10s)...`);
    const { receipt } = await ctx.wallet.sendTx(await claimMethod.getExecutionPayload(), {
      from: account.address,
    });
    console.log(`  ${alias} claim tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  } else {
    console.log(`  ${alias} not initialized on the live rollup; deploying (real proof, ~10s)...`);
    const deployMethod = await account.getDeployMethod();
    const { receipt } = await deployMethod.send({ from: NO_FROM, fee: { paymentMethod: claimMethod } });
    console.log(`  ${alias} deploy tx: ${receipt.txHash.toString()} (block ${receipt.blockNumber})`);
  }

  await claims.clear();
}
