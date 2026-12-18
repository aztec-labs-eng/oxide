import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { BatchCall, type Contract, toSimulateOptions } from '@aztec-labs/aztec.js/contracts';
import { Fr } from '@aztec-labs/aztec.js/fields';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import { BlockHeader, Capsule } from '@aztec-labs/stdlib/tx';

import { OPERATION_WITNESS_CAPSULE } from '@oxide/oxide-lib/oxide_constants.gen.js';
import { TEEMetadata, ZERO_K1_NOTE_SIGNATURE } from '@oxide/oxide-lib/types.js';

import type { L2SubmitContext } from './l2_operations.js';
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
    resolveSpendMetadata?: SpendMetadataResolver;
    resolveDepositSpendMetadata?: DepositSpendMetadataResolver;
  },
) {
  const { contract, signer, intent } = args;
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
  return { capsule, operation, signed, anchorBlockHeader };
}

export async function submitAttestedOperation(
  ctx: L2SubmitContext,
  sender: AztecAddress,
  args: Parameters<typeof prepareAttestedOperation>[1],
) {
  if (args.intent.withdraw) {
    throw new Error('Use the attested withdrawal recovery and finalization route');
  }
  const { contract, intent } = args;
  const { capsule } = await prepareAttestedOperation(ctx, args);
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
  const payload = await new BatchCall(ctx.wallet, [call]).request({ capsules: [capsule] });
  await ctx.wallet.simulateTx(payload, toSimulateOptions({ from: sender, additionalScopes: [intent.from] }));
  return new BatchCall(ctx.wallet, [call]).send({
    from: sender,
    additionalScopes: [intent.from],
    capsules: [capsule],
    fee: ctx.paymentMethod && { paymentMethod: ctx.paymentMethod },
  });
}
