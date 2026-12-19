import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, type Contract } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { BlockHeader, Capsule } from '@aztec-labs/stdlib/tx';

import { getUserPayloadHash } from '@oxide/oxide-lib/content_hash.js';
import { OPERATION_WITNESS_CAPSULE } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { TEEMetadata, ZERO_K1_NOTE_SIGNATURE } from '@oxide/oxide-lib/types.js';

import { buildRecoveryChunkCapsules } from './capsules.js';
import type { L2SubmitContext } from './l2_operations.js';
import { assertRecoveryChunksFitInTx, buildRecoveryData, buildSignedFinalizationData } from './submitted_withdrawal.js';
import {
  type DepositSpendMetadataResolver,
  type SpendMetadataResolver,
  collectAccountingEffects,
  hydrateTokenOperation,
} from './token_operations_collector.js';
import type { RegisteredTeeSigner } from './types.js';

export interface AttestedIntent {
  from: AztecAddress;
  to: AztecAddress;
  amount: bigint;
  withdraw: boolean;
  executor: EthAddress;
  userPayloadHash: Fr;
  proverTip: bigint;
}

function signatureFields(signature = ZERO_K1_NOTE_SIGNATURE): Fr[] {
  return [signature.sLo, signature.sHi, signature.rLo, signature.rHi];
}

/** Prepare from included inventory, attest, then simulate and prove the exact hardened call. */
export async function prepareAttestedOperation(
  ctx: L2SubmitContext,
  args: {
    contract: Contract;
    signer: RegisteredTeeSigner;
    intent: AttestedIntent;
    withdrawal?: { userPayload: Buffer; recoveryMemo?: Buffer };
    resolveSpendMetadata?: SpendMetadataResolver;
    resolveDepositSpendMetadata?: DepositSpendMetadataResolver;
  },
) {
  const { contract, signer, intent } = args;
  const withdrawOps = intent.withdraw
    ? [
        {
          kind: 'withdraw' as const,
          from: intent.from,
          amount: intent.amount,
          executor: intent.executor,
          proverTip: intent.proverTip,
          userPayload: args.withdrawal?.userPayload ?? Buffer.alloc(0),
          recoveryMemo: args.withdrawal?.recoveryMemo,
        },
      ]
    : [];
  if (
    intent.withdraw &&
    (!args.withdrawal || !getUserPayloadHash(args.withdrawal.userPayload).equals(intent.userPayloadHash))
  ) {
    throw new Error('Withdrawal payload must match its attested hash');
  }
  assertRecoveryChunksFitInTx(withdrawOps);
  const outputRandomness = [Fr.random(), Fr.random()];
  const withdrawalRandomness = Fr.random();
  const noirIntent = {
    from: intent.from,
    to: intent.to,
    amount: intent.amount,
    withdraw: intent.withdraw,
    executor: intent.executor,
    // eslint-disable-next-line camelcase -- The Noir ABI fixes this field name.
    user_payload_hash: intent.userPayloadHash,
    // eslint-disable-next-line camelcase -- The Noir ABI fixes this field name.
    prover_tip: intent.proverTip,
  };
  const preview = await ctx.wallet.executeUtility(
    await contract.methods
      .prepare_attested_operation(noirIntent, outputRandomness, withdrawalRandomness)
      .getFunctionCall(),
    { scopes: [intent.from] },
  );
  const anchorBlockHeader = BlockHeader.fromFields(preview.result);
  const collected = collectAccountingEffects(contract.address, preview.offchainEffects);
  const operation = await hydrateTokenOperation(ctx.chain, {
    tokenAddress: contract.address,
    teeRegistry: signer.teeRegistry,
    anchorBlockHeader,
    collected,
    resolveSpendMetadata: args.resolveSpendMetadata,
    resolveDepositSpendMetadata: args.resolveDepositSpendMetadata,
  });
  operation.attestationVersion = 1;
  const signed = await signer.signTokenOperation(operation);
  if (!signed.manifestDigest) {
    throw new Error('Enclave does not support attested operations');
  }
  const metadata = TEEMetadata.fromPublicKey(
    signed.publicKey,
    await anchorBlockHeader.hash(),
    new Fr(signed.registrationLeafIndex),
  );
  const slot = await poseidon2Hash([
    new Fr(OPERATION_WITNESS_CAPSULE),
    intent.from.toField(),
    intent.to.toField(),
    new Fr(intent.amount),
    new Fr(intent.withdraw ? 1 : 0),
    intent.executor.toField(),
    intent.userPayloadHash,
    new Fr(intent.proverTip),
  ]);
  const capsule = new Capsule(contract.address, slot, [
    ...metadata.toFields(),
    ...outputRandomness,
    ...signatureFields(signed.signatures[0]),
    ...signatureFields(signed.signatures[1]),
    withdrawalRandomness,
    ...signatureFields(signed.withdrawalSignatures[0]),
  ]);
  const finalizationData = buildSignedFinalizationData(withdrawOps, operation, signed);
  const recoveryCapsules = await buildRecoveryChunkCapsules(
    contract.address,
    buildRecoveryData(withdrawOps, finalizationData),
  );
  return { capsule, capsules: [capsule, ...recoveryCapsules], operation, signed, anchorBlockHeader, finalizationData };
}

/** Retry only a circuit anchor rejection before broadcast. Compose card calls inside the callback. */
export async function withAttestedOperationRetries<T>(
  ctx: L2SubmitContext,
  args: Parameters<typeof prepareAttestedOperation>[1],
  submit: (prepared: Awaited<ReturnType<typeof prepareAttestedOperation>>) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const prepared = await prepareAttestedOperation(ctx, args);
    try {
      return await submit(prepared);
    } catch (error) {
      // The circuit rejects this anchor before proving or broadcast. Other send failures are never retried.
      if (attempt === 2 || !(error instanceof Error) || !error.message.includes('operation anchor mismatch')) {
        throw error;
      }
    }
  }
  throw new Error('Attested operation exhausted anchor retries');
}

export function submitAttestedOperation(
  ctx: L2SubmitContext,
  sender: AztecAddress,
  args: Parameters<typeof prepareAttestedOperation>[1],
) {
  const { contract, intent } = args;
  return withAttestedOperationRetries(ctx, args, async ({ capsules }) => {
    const nonce = sender.equals(intent.from) ? Fr.ZERO : Fr.random();
    let call = contract.methods.execute_attested_operation(
      intent.from,
      intent.to,
      intent.amount,
      intent.withdraw,
      intent.executor,
      intent.userPayloadHash,
      intent.proverTip,
      nonce,
    );
    if (!sender.equals(intent.from)) {
      call = call.with({
        authWitnesses: [
          await ctx.wallet.createAuthWit(intent.from, { caller: sender, call: await call.getFunctionCall() }),
        ],
      });
    }
    return new BatchCall(ctx.wallet, [call]).send({
      from: sender,
      additionalScopes: [intent.from],
      capsules,
      fee: ctx.paymentMethod && { paymentMethod: ctx.paymentMethod },
    });
  });
}
