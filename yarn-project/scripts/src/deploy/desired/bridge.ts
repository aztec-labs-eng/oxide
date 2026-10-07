import { FeeJuicePortalAbi } from '@aztec-foundation/l1-artifacts';
import { generateClaimSecret } from '@aztec-labs/aztec.js/ethereum';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { computeSecretHash } from '@aztec-labs/stdlib/hash';

import type { FeeJuicePendingClaim } from '@oxide/deploy-lib/fee_juice.js';

import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  type Hex,
  type TransactionSerializable,
  type TransactionSerialized,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseEventLogs,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { z } from 'zod';

import type { DesiredContext } from './context.js';
import type { ResolvedLabel } from './resolve.js';

const BridgeRecord = z.strictObject({
  schema: z.literal(1),
  recipient: z.string(),
  amount: z.string(),
  chainId: z.string(),
  portal: z.string(),
  sender: z.string(),
  claimSecret: z.string(),
  claimSecretHash: z.string(),
  transaction: z.string(),
  hash: z.string(),
});

export async function validateBridgeRecord(record: z.infer<typeof BridgeRecord>): Promise<void> {
  try {
    const transaction = parseTransaction(record.transaction as Hex);
    const sender = await recoverTransactionAddress({
      serializedTransaction: record.transaction as TransactionSerialized,
    });
    const secretHash = (await computeSecretHash(Fr.fromHexString(record.claimSecret))).toString();
    const calldata = encodeFunctionData({
      abi: FeeJuicePortalAbi,
      functionName: 'depositToAztecPublic',
      args: [record.recipient as Hex, BigInt(record.amount), secretHash],
    });
    if (
      keccak256(record.transaction as Hex) !== record.hash ||
      transaction.to?.toLowerCase() !== record.portal ||
      sender.toLowerCase() !== record.sender ||
      String(transaction.chainId) !== record.chainId ||
      (transaction.value ?? 0n) !== 0n ||
      transaction.data !== calldata ||
      secretHash !== record.claimSecretHash ||
      BigInt(record.amount) <= 0n
    ) {
      throw new Error('mismatch');
    }
  } catch {
    throw new Error('The saved fee-juice transaction does not match its bridge inputs.');
  }
}

async function bridgeTerminal(context: DesiredContext, record: z.infer<typeof BridgeRecord>): Promise<boolean> {
  let receipt;
  try {
    receipt = await context.client.getTransactionReceipt({ hash: record.hash as Hex });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'TransactionReceiptNotFoundError') {
      throw error;
    }
  }
  if (receipt?.status === 'success') {
    return false;
  }
  const finalized = await context.client.getBlock({ blockTag: 'finalized' });
  if (receipt) {
    return receipt.blockNumber <= finalized.number;
  }
  const nonce = await context.client.getTransactionCount({
    address: record.sender as Hex,
    blockNumber: finalized.number,
  });
  return nonce > parseTransaction(record.transaction as Hex).nonce!;
}

export function bridgeAccount(
  context: DesiredContext,
  label: ResolvedLabel,
  recipient: string,
  amount: bigint,
  attempt?: number,
): Promise<FeeJuicePendingClaim>;
export function bridgeAccount(
  context: DesiredContext,
  label: ResolvedLabel,
  recipient: string,
  amount: bigint,
  attempt: number,
  readOnly: true,
): Promise<FeeJuicePendingClaim | undefined>;
export async function bridgeAccount(
  context: DesiredContext,
  label: ResolvedLabel,
  recipient: string,
  amount: bigint,
  attempt = 0,
  readOnly = false,
): Promise<FeeJuicePendingClaim | undefined> {
  if (amount <= 0n) {
    throw new Error('A new L2 account needs a positive fee-juice funding amount.');
  }
  const prefix = `/oxide/${context.spec.environment}/desired/fee-juice/${label.config.rollupVersion}/${recipient}`;
  const name = `${prefix}/${attempt}`;
  const expected = {
    recipient,
    amount: String(amount),
    chainId: context.spec.l1.chainId,
    portal: label.network.feeAssetPortal.toLowerCase(),
    sender: context.spec.l1.deployer.address,
  };
  const read = async (which = attempt) => {
    try {
      const value = await context.aws.ssm.send(
        new GetParameterCommand({ Name: `${prefix}/${which}`, WithDecryption: true }),
      );
      const record = BridgeRecord.parse(JSON.parse(value.Parameter?.Value ?? 'null'));
      for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
        if (key === 'amount' && which !== attempt) {
          continue;
        }
        if (record[key] !== expected[key]) {
          throw new Error(`The saved fee-juice bridge for ${recipient} has different ${key}.`);
        }
      }
      await validateBridgeRecord(record);
      return record;
    } catch (error) {
      if (error instanceof Error && error.name === 'ParameterNotFound') {
        return undefined;
      }
      throw error;
    }
  };
  let record = await read();
  if (!record) {
    if (attempt > 0) {
      const previous = await read(attempt - 1);
      if (!previous || !(await bridgeTerminal(context, previous))) {
        throw new Error(
          'A replacement bridge requires a finalized failed or consumed-nonce predecessor. Restore the previous fundingAttempt or wait for finality.',
        );
      }
    }
    if (readOnly) {
      return undefined;
    }
    const signer = await context.signer(context.spec.l1.deployer);
    const allowance = await context.client.readContract({
      address: label.network.feeAsset,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [signer.account.address, label.network.feeAssetPortal],
    });
    if (allowance < amount) {
      const hash = await signer.wallet.writeContract({
        address: label.network.feeAsset,
        abi: erc20Abi,
        functionName: 'approve',
        args: [label.network.feeAssetPortal, amount],
        chain: signer.wallet.chain,
        account: signer.account,
      });
      if ((await context.client.waitForTransactionReceipt({ hash })).status !== 'success') {
        throw new Error('The fee-juice token approval reverted.');
      }
    }
    const [claimSecret, claimSecretHash] = await generateClaimSecret();
    const request = await signer.wallet.prepareTransactionRequest({
      account: signer.account,
      chain: signer.wallet.chain,
      to: label.network.feeAssetPortal,
      data: encodeFunctionData({
        abi: FeeJuicePortalAbi,
        functionName: 'depositToAztecPublic',
        args: [recipient as Hex, amount, claimSecretHash.toString()],
      }),
    });
    request.gas = (request.gas ?? 0n) + 100_000n;
    const transaction = await signer.account.signTransaction(request as TransactionSerializable);
    const prepared = {
      schema: 1 as const,
      ...expected,
      claimSecret: claimSecret.toString(),
      claimSecretHash: claimSecretHash.toString(),
      transaction,
      hash: keccak256(transaction),
    };
    try {
      await context.aws.ssm.send(
        new PutParameterCommand({
          Name: name,
          Type: 'SecureString',
          KeyId: context.spec.manifest.kmsKeyArn,
          Value: JSON.stringify(prepared),
          Overwrite: false,
        }),
      );
    } catch (error) {
      record = await read();
      if (!record) {
        throw error;
      }
    }
    record ??= await read();
    if (!record) {
      throw new Error('The fee-juice bridge was not stored before broadcast.');
    }
  }
  let receipt;
  try {
    receipt = await context.client.getTransactionReceipt({ hash: record.hash as Hex });
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'TransactionReceiptNotFoundError') {
      throw error;
    }
  }
  if (!receipt) {
    if (await bridgeTerminal(context, record)) {
      throw new Error(
        'The saved bridge nonce was consumed without this deposit. Increment fundingAttempt in desired state and save a new plan.',
      );
    }
    if (readOnly) {
      return undefined;
    }
    try {
      await context.client.sendRawTransaction({ serializedTransaction: record.transaction as Hex });
    } catch {
      receipt = await context.client.getTransactionReceipt({ hash: record.hash as Hex }).catch(() => undefined);
      if (!receipt) {
        throw new Error(
          `The saved fee-juice transaction ${record.hash} has not been confirmed. Its signed bytes are retained. Check its pending status before retrying; a finalized consumed nonce needs a new fundingAttempt plan.`,
        );
      }
    }
    receipt ??= await context.client.waitForTransactionReceipt({ hash: record.hash as Hex });
  }
  if (receipt.status !== 'success') {
    throw new Error(
      `The saved fee-juice bridge ${record.hash} reverted. Once finalized, increment fundingAttempt in desired state and save a new plan.`,
    );
  }
  const logs = parseEventLogs({ abi: FeeJuicePortalAbi, eventName: 'DepositToAztecPublic', logs: receipt.logs });
  const event = logs.find(
    log =>
      log.address.toLowerCase() === expected.portal &&
      log.args.to.toLowerCase() === recipient.toLowerCase() &&
      log.args.amount === amount &&
      log.args.secretHash.toLowerCase() === record.claimSecretHash.toLowerCase(),
  );
  if (!event) {
    throw new Error('The saved fee-juice bridge receipt has no matching deposit event.');
  }
  return {
    claimAmount: String(amount),
    claimSecret: record.claimSecret,
    messageHash: event.args.key,
    messageLeafIndex: String(event.args.index),
  };
}
