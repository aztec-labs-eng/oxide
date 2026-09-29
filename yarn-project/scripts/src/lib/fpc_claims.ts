import { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { FeePaymentMethod } from '@aztec-labs/aztec.js/fee';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { isL1ToL2MessageReady, waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { createEthereumChain } from '@aztec-labs/ethereum/chain';
import { FeeJuiceContract } from '@aztec-labs/noir-contracts.js/FeeJuice';
import { ProtocolContractAddress } from '@aztec-labs/protocol-contracts';
import type { EmbeddedWallet } from '@aztec-labs/wallets/embedded';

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

/** Claims claimable deposits to the FPC. */
export async function claimFPCDeposits(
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
    await waitForFPCDepositToBeClaimableAndClaim(node, wallet, from, beneficiary, { feeAssetAmount, key, index }, opts);
  }

  const balance = await getFeeJuiceBalance(beneficiary, node);
  console.log(`FPC ${beneficiary.toString()} fee juice balance: ${balance}`);
}

export async function waitForFPCDepositToBeClaimableAndClaim(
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
