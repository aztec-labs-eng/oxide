import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { L1FeeJuicePortalManager } from '@aztec/aztec.js/ethereum';
import { FeeJuicePaymentMethodWithClaim } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import { waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import type { ExtendedViemWalletClient } from '@aztec/ethereum/types';
import { createLogger } from '@aztec/foundation/log';

import type { VersionState } from '../lib/state.js';

/**
 * Fee-juice provisioning for envs whose L2 txs pay with fee juice bridged from L1 (no sponsored
 * FPC). Bridges the env's L1 fee asset ($AZTEC) from the deployer EOA to `recipient`'s public
 * fee-juice balance, crash-safe: the claim coordinates are persisted to version SSM
 * (`fee-juice-pending-claim`) immediately after the L1 bridge tx, so a crash between bridge and
 * claim resumes from the stored claim instead of stranding the funds. The deployer must already
 * HOLD the fee asset — `bridgeTokensPublic(mint=false)` — so the L1 balance is preflight-checked
 * before broadcasting.
 */

/** Base units (18-dec). Overridable per version via the `fee-juice-bridge-amount` seed input. */
export const DEFAULT_FEE_JUICE_BRIDGE_AMOUNT = 10n ** 20n;
/** Balance under which a re-run tops up. */
export const DEFAULT_FEE_JUICE_MIN_BALANCE = 10n ** 19n;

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
 * Ensure `recipient` can pay L2 fees: no-op when its fee-juice balance is already at `minBalance`,
 * otherwise resume-or-start a bridge and wait for the L1→L2 message to ripen (plain wait — fee-juice
 * envs never self-drive filler blocks). Returns the claim-and-pay method for the recipient's next tx
 * (the canonical way a fresh account claims bridged juice), or undefined when no claim is pending.
 * The caller must `state.clearFeeJuicePendingClaim()` once the tx paying with the returned method
 * has mined.
 */
export async function ensureFeeJuice(
  state: VersionState,
  node: AztecNode,
  l1Client: ExtendedViemWalletClient,
  recipient: AztecAddress,
  opts: { minBalance?: bigint; bridgeAmount?: bigint; timeoutSeconds?: number } = {},
): Promise<FeeJuicePaymentMethodWithClaim | undefined> {
  const minBalance = opts.minBalance ?? DEFAULT_FEE_JUICE_MIN_BALANCE;
  const bridgeAmount = opts.bridgeAmount ?? DEFAULT_FEE_JUICE_BRIDGE_AMOUNT;
  const timeoutSeconds = opts.timeoutSeconds ?? 30 * 60;

  const balance = await getFeeJuiceBalance(recipient, node);
  if (balance >= minBalance) {
    console.log(`Fee-juice balance of ${recipient.toString()} is ${balance} (>= ${minBalance}) — no bridge needed.`);
    return undefined;
  }

  let pending = await state.getFeeJuicePendingClaim();
  if (pending) {
    console.log(`Resuming pending fee-juice claim from ${state.versionParam('fee-juice-pending-claim')}.`);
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
    await state.setFeeJuicePendingClaim(pending);
    console.log(`Persisted pending claim to ${state.versionParam('fee-juice-pending-claim')}.`);
  }

  console.log('Waiting for the fee-juice L1→L2 message to become consumable...');
  await waitForL1ToL2MessageReady(node, Fr.fromHexString(pending.messageHash), { timeoutSeconds });

  return new FeeJuicePaymentMethodWithClaim(recipient, {
    claimAmount: BigInt(pending.claimAmount),
    claimSecret: Fr.fromHexString(pending.claimSecret),
    messageLeafIndex: BigInt(pending.messageLeafIndex),
  });
}

/** The version's configured bridge amount (`fee-juice-bridge-amount` seed input) or the default. */
export async function feeJuiceBridgeAmount(state: VersionState): Promise<bigint> {
  const raw = await state.getFeeJuiceBridgeAmount();
  return raw ? BigInt(raw) : DEFAULT_FEE_JUICE_BRIDGE_AMOUNT;
}
