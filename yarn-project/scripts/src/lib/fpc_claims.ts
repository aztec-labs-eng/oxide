import { AztecAddress } from '@aztec/aztec.js/addresses';
import type { FeePaymentMethod } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import { isL1ToL2MessageReady, waitForL1ToL2MessageReady } from '@aztec/aztec.js/messaging';
import type { AztecNode } from '@aztec/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec/aztec.js/utils';
import { createEthereumChain } from '@aztec/ethereum/chain';
import { FeeJuiceContract } from '@aztec/noir-contracts.js/FeeJuice';
import { ProtocolContractAddress } from '@aztec/protocol-contracts';
import type { EmbeddedWallet } from '@aztec/wallets/embedded';

import * as env from '@oxide/deploy-lib/env.js';
import { IFPCFunderAbi, OxidePortalAbi } from '@oxide/l1-contracts';
import { PORTAL_CONSTANT_SECRET } from '@oxide/oxide-lib/oxide_constants.gen.js';

import { type Address, createPublicClient, http } from 'viem';

/** One `Funded` event: a fee juice deposit the FPCFunder made for its beneficiary. */
export interface FundedDeposit {
  feeAssetAmount: bigint;
  /** L1→L2 message key (hash). */
  key: `0x${string}`;
  /** Inbox leaf index of the message. */
  index: bigint;
}

/**
 * Sweep the FPCFunder's recent `Funded` deposits (default log lookback) and claim the consumable ones for the
 * funder's beneficiary. The sponsored ops call this before operating, so usage tops the sponsor up. Messages
 * that are not consumable yet are skipped — a later op picks them up. Prints the beneficiary's fee juice
 * balance at the end.
 */
export async function claimPendingFundedDeposits(
  node: AztecNode,
  wallet: EmbeddedWallet,
  from: AztecAddress,
  opts: { paymentMethod?: FeePaymentMethod } = {},
): Promise<void> {
  const info = await node.getNodeInfo();
  const chain = createEthereumChain([env.ethereumHost()], info.l1ChainId).chainInfo;
  const publicClient = createPublicClient({ chain, transport: http(env.ethereumHost()) });

  const fpcFunder = (await publicClient.readContract({
    address: env.portalAddress(),
    abi: OxidePortalAbi,
    functionName: 'FPC_FUNDER',
  })) as Address;
  const beneficiary = AztecAddress.fromStringUnsafe(
    await publicClient.readContract({ address: fpcFunder, abi: IFPCFunderAbi, functionName: 'L2_BENEFICIARY' }),
  );

  const head = await publicClient.getBlockNumber();
  const lookback = env.logLookbackBlocks();
  const logs = await publicClient.getContractEvents({
    address: fpcFunder,
    abi: IFPCFunderAbi,
    eventName: 'Funded',
    fromBlock: head > lookback ? head - lookback : 0n,
  });

  for (const log of logs) {
    const { feeAssetAmount, key, index } = log.args;
    if (feeAssetAmount === undefined || key === undefined || index === undefined) {
      throw new Error(`Funded log ${log.transactionHash} is missing args.`);
    }
    if (!(await isL1ToL2MessageReady(node, Fr.fromHexString(key)))) {
      console.log(`  Funded deposit at leaf ${index} is not consumable yet; skipping.`);
      continue;
    }
    await claimFundedDeposit(node, wallet, from, beneficiary, { feeAssetAmount, key, index }, opts);
  }

  const balance = await getFeeJuiceBalance(beneficiary, node);
  console.log(`FPC ${beneficiary.toString()} fee juice balance: ${balance}`);
}

/**
 * Claim one `Funded` deposit on L2 for `beneficiary` (the funder's constant secret is public). Waits until the
 * message is consumable, then sends `FeeJuice.claim` from `from`. Returns false when the message was already
 * claimed.
 */
export async function claimFundedDeposit(
  node: AztecNode,
  wallet: EmbeddedWallet,
  from: AztecAddress,
  beneficiary: AztecAddress,
  deposit: FundedDeposit,
  opts: { paymentMethod?: FeePaymentMethod; timeoutSeconds?: number } = {},
): Promise<boolean> {
  await waitForL1ToL2MessageReady(node, Fr.fromHexString(deposit.key), {
    timeoutSeconds: opts.timeoutSeconds ?? 15 * 60,
  });

  const feeJuice = FeeJuiceContract.at(ProtocolContractAddress.FeeJuice, wallet);
  try {
    const { receipt } = await feeJuice.methods
      .claim(beneficiary, deposit.feeAssetAmount, new Fr(PORTAL_CONSTANT_SECRET), new Fr(deposit.index))
      .send({ from, fee: opts.paymentMethod && { paymentMethod: opts.paymentMethod } });
    console.log(
      `  claimed ${deposit.feeAssetAmount} fee juice for ${beneficiary.toString()} ` +
        `(leaf ${deposit.index}, tx ${receipt.txHash.toString()})`,
    );
    return true;
  } catch (err) {
    // A spent L1→L2 message: the PXE simulation reports "No non-nullified L1 to L2 message found", and a
    // raced send fails on the duplicate nullifier. Both mean someone already claimed this deposit.
    if (err instanceof Error && /non-nullified|nullifier/i.test(err.message)) {
      console.log(`  leaf ${deposit.index} already claimed; skipping.`);
      return false;
    }
    throw err;
  }
}
