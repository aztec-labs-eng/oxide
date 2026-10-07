import { TestERC20Abi } from '@oxide/l1-contracts';

import { GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm';
import {
  type Hex,
  type TransactionSerializable,
  type TransactionSerialized,
  encodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';
import { z } from 'zod';

import type { DesiredContext } from './context.js';
import { digest } from './plan.js';
import type { ResolvedLabel } from './resolve.js';
import type { Resources } from './resources.js';

const RecordSchema = z.strictObject({
  schema: z.literal(1),
  intent: z.string(),
  transaction: z.string().regex(/^0x[0-9a-f]+$/),
  hash: z.string().regex(/^0x[0-9a-f]{64}$/),
});

export async function addTestFunding(
  resources: Resources,
  context: DesiredContext,
  label: ResolvedLabel,
  dependencies: string[],
) {
  const funding = label.config.testFunding;
  if (!funding) {
    return [];
  }
  if (context.spec.environment === 'prod') {
    throw new Error('Test token funding is not permitted in production.');
  }
  const signer = await context.signer(context.spec.l1.deployer);
  const ids: string[] = [];
  for (const [recipient, amount] of Object.entries({
    depositSubsidy: funding.depositAmount,
    withdrawalSubsidy: funding.withdrawalAmount,
    proverSubsidy: funding.withdrawalAmount,
  }) as ['depositSubsidy' | 'withdrawalSubsidy' | 'proverSubsidy', string][]) {
    if (BigInt(amount) === 0n) {
      continue;
    }
    const token = context.spec.l1.token.address as Hex;
    const pays = label.config.existing?.[recipient]?.checks?.TOKEN ?? label.inputs.token;
    if (pays.toLowerCase() !== token.toLowerCase()) {
      console.log(`Test funding skips ${recipient} of ${label.version}: it pays ${pays}, not the environment token.`);
      continue;
    }
    const target = label.predicted.addresses[recipient];
    const data = encodeFunctionData({ abi: TestERC20Abi, functionName: 'mint', args: [target, BigInt(amount)] });
    const intent = {
      chainId: context.spec.l1.chainId,
      token,
      target,
      amount,
      epoch: funding.epoch,
      signer: signer.identity,
    };
    const name = `/oxide/${context.spec.environment}/desired/fund/${label.version}/${funding.epoch}/${recipient}`;
    const read = async () => {
      let record;
      try {
        record = RecordSchema.parse(
          JSON.parse(
            (await context.aws.ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter
              ?.Value ?? 'null',
          ),
        );
      } catch (error) {
        if (error instanceof Error && error.name === 'ParameterNotFound') {
          return null;
        }
        throw error;
      }
      const tx = parseTransaction(record.transaction as Hex);
      if (
        record.intent !== digest(intent) ||
        record.hash !== keccak256(record.transaction as Hex) ||
        tx.chainId !== Number(context.spec.l1.chainId) ||
        tx.to?.toLowerCase() !== token ||
        tx.data !== data ||
        (tx.value ?? 0n) !== 0n ||
        (
          await recoverTransactionAddress({ serializedTransaction: record.transaction as TransactionSerialized })
        ).toLowerCase() !== signer.identity.address
      ) {
        throw new Error('The saved funding transaction differs from the reviewed call.');
      }
      return record;
    };
    const receipt = async (hash: Hex) => {
      try {
        return await context.client.getTransactionReceipt({ hash });
      } catch (error) {
        if (error instanceof Error && error.name === 'TransactionReceiptNotFoundError') {
          return undefined;
        }
        throw error;
      }
    };
    ids.push(
      resources.add({
        declaration: {
          id: `labels/${label.version}/actions/fund/${recipient}`,
          kind: 'l1-binding',
          phase: 'fund',
          operation: 'converge',
          dependencies: dependencies.sort(),
          inputs: intent,
        },
        observe: async () => {
          const record = await read();
          const confirmed = record ? await receipt(record.hash as Hex) : undefined;
          const consumed =
            record && !confirmed
              ? (await context.client.getTransactionCount({ address: signer.account.address, blockTag: 'finalized' })) >
                parseTransaction(record.transaction as Hex).nonce!
              : false;
          return {
            state: confirmed?.status === 'success' ? 'complete' : record ? 'pending' : 'absent',
            recoveryStates: ['pending'],
            complete: confirmed?.status === 'success',
            ...(confirmed?.status === 'reverted' || consumed
              ? { blocked: 'The saved funding transaction failed. Review a new funding epoch before retrying.' }
              : {}),
            delta: { mint: amount, token, recipient: target, epoch: funding.epoch, transaction: record?.hash ?? null },
          };
        },
        apply: async () => {
          let record = await read();
          if (!record) {
            const request = await signer.wallet.prepareTransactionRequest({
              account: signer.account,
              chain: signer.wallet.chain,
              to: token,
              data,
            });
            request.gas = ((request.gas ?? 0n) * 3n) / 2n;
            const transaction = await signer.account.signTransaction(request as TransactionSerializable);
            const prepared = { schema: 1, intent: digest(intent), transaction, hash: keccak256(transaction) };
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
              throw new Error('Funding was not stored before broadcast.');
            }
          }
          let confirmed = await receipt(record.hash as Hex);
          if (!confirmed) {
            try {
              await context.client.sendRawTransaction({
                serializedTransaction: record.transaction as TransactionSerialized,
              });
            } catch {
              confirmed = await receipt(record.hash as Hex);
              if (!confirmed) {
                throw new Error('The funding transaction outcome is unknown. Its signed bytes are retained for retry.');
              }
            }
            confirmed ??= await context.client.waitForTransactionReceipt({ hash: record.hash as Hex });
          }
          if (confirmed.status !== 'success') {
            throw new Error('The funding transaction reverted. Review a new funding epoch.');
          }
        },
      }),
    );
  }
  return ids;
}
