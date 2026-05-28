import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import {
  BatchCall,
  type Contract,
  type ContractFunctionInteraction,
  toSimulateOptions,
} from '@aztec/aztec.js/contracts';
import type { SponsoredFeePaymentMethod } from '@aztec/aztec.js/fee/testing';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { poseidon2Hash } from '@aztec/foundation/crypto/poseidon';
import { Capsule, type TxReceipt } from '@aztec/stdlib/tx';

import { getWithdrawContentHash } from '@oxide/oxide-lib/content_hash.js';
import type { DepositClaim, SignTokenOperationOutput, TeeSigner, TokenOperation } from '@oxide/oxide-lib/types.js';
import { TEEMetadata } from '@oxide/oxide-lib/types.js';

import {
  NOTE_SIGNATURE_CAPSULE_SLOT,
  WITHDRAWAL_SIGNATURE_CAPSULE_SLOT,
  buildSeedCapsule,
  buildStrictModeCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
  buildTeeWithdrawalMessageHashesCapsule,
} from './capsules.js';
import { type SpendMetadataResolver, buildTokenOperation, collectTokenEffects } from './token_operations_collector.js';

/**
 * Wallet + node + fee context shared across submissions.
 */
export interface L2SubmitContext {
  wallet: Wallet;
  node: AztecNode;
  paymentMethod?: SponsoredFeePaymentMethod;
}

/**
 * One contract call within a submission's operation list. Each variant maps to exactly one
 * `AssertedTokenContract` method; the bridge assertions (deposits, withdrawals) the TEE balance
 * invariant checks are inferred from the variants present.
 */
export type Operation =
  | {
      kind: 'claim';
      /** L2 account that receives the minted note. */
      recipient: AztecAddress;
      amount: bigint;
      messageSecret: Fr;
      /** Index of the L1 -> L2 message leaf returned by the inbox. */
      messageLeafIndex: bigint;
      /** Message-key hash the inbox emitted; used to fetch the membership witness. */
      messageKey: Fr;
    }
  | {
      kind: 'transfer';
      /** Owner of the notes being spent. Must equal the batch `from`. */
      from: AztecAddress;
      to: AztecAddress;
      amount: bigint;
    }
  | {
      kind: 'withdraw';
      /** Owner of the notes being spent. Must equal the batch `from`. */
      from: AztecAddress;
      l1Recipient: EthAddress;
      amount: bigint;
    };

export interface SubmitResult {
  receipt: TxReceipt;
  /** Fully hydrated and signed operation for this token (notes, withdrawals, deposits, etc.). */
  tokenOperation: TokenOperation;
  /** TEE signatures, indexed in operation order. */
  signOutput: SignTokenOperationOutput;
}

function buildOperationCall(contract: Contract, op: Operation, capsules: Capsule[]): ContractFunctionInteraction {
  switch (op.kind) {
    case 'claim':
      return contract.methods
        .claim(op.recipient, op.amount, op.messageSecret, new Fr(op.messageLeafIndex))
        .with({ capsules });
    case 'transfer':
      return contract.methods.transfer_private_to_private(op.from, op.to, op.amount, 0).with({ capsules });
    case 'withdraw':
      return contract.methods.withdraw(op.from, op.l1Recipient, op.amount).with({ capsules });
  }
}

/**
 * Build, simulate, sign, and submit a batched operation against one token as a single tx with
 * `from` as the sender. Every `transfer`/`withdraw` in `operations` must have its `from` field
 * equal to that sender (the contract enforces `from == msg_sender()`); `claim`'s `recipient` is
 * unconstrained.
 *
 * Pipeline:
 *   1. `[reset_randomness_index, ...opSim]` is simulated.
 *   2. `collectTokenEffects` squashes same-tx / same-phase create+nullify pairs. Squashed
 *      insertions need dummy signature capsules so strict-mode `load_signature` doesn't trip.
 *   3. `buildTokenOperation` + TEE sign.
 *   4. `[reset_randomness_index, ...opReal, publish_da]` is sent. Calls carry the seed capsule,
 *      strict-mode capsule, real signature capsules, dummy capsules for transient insertions,
 *      and (for `withdraw` operations) a per-withdraw signature capsule keyed by content hash
 *      so `publish_withdrawal` can emit the withdrawal signature.
 */
export async function submit(
  ctx: L2SubmitContext,
  from: AztecAddress,
  args: {
    contract: Contract;
    signer: TeeSigner;
    operations: Operation[];
    /** Resolves a nullification effect into the spend metadata the TEE needs. Optional — only
     *  required when the simulated batch produces at least one nullification (e.g. transfer or
     *  withdraw spends an existing note). A claim-only batch can omit it; `submit` throws a
     *  clear error if a nullification shows up without a resolver. */
    resolveSpendMetadata?: SpendMetadataResolver;
  },
): Promise<SubmitResult> {
  const { contract, signer, operations, resolveSpendMetadata } = args;
  if (operations.length === 0) {
    throw new Error('submit called with no operations');
  }
  for (const op of operations) {
    if ((op.kind === 'transfer' || op.kind === 'withdraw') && !op.from.equals(from)) {
      throw new Error(`Operation ${op.kind}: from (${op.from}) must equal the batch sender (${from})`);
    }
  }

  const { wallet, node, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  const seedCapsule = buildSeedCapsule(contract.address);
  const resetCall = contract.methods.reset_randomness_index();

  // 1. Build + run simulation.
  const simBatchCalls: ContractFunctionInteraction[] = [resetCall];
  for (const op of operations) {
    simBatchCalls.push(buildOperationCall(contract, op, [seedCapsule]));
  }

  const simPayload = await new BatchCall(wallet, simBatchCalls).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from, fee }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const anchorBlockHash = await anchorBlockHeader.hash();

  // 2. Effects collection (filters offchain effects by contract address).
  const collected = collectTokenEffects(contract.address, simResult.offchainEffects);

  // Bridge assertions: claims need an inbox membership witness fetched from the node. Withdrawals
  // flow through the offchain `WithdrawalEffect` the collector already parsed (with the
  // contract-derived per-withdrawal randomness), so no handrolled withdrawals accumulator here.
  const deposits: DepositClaim[] = [];
  for (const op of operations) {
    if (op.kind === 'claim') {
      const witness = await node.getL1ToL2MessageMembershipWitness(anchorBlockHash, op.messageKey);
      if (!witness) {
        throw new Error(`No L1->L2 membership witness for deposit message ${op.messageKey}`);
      }
      const [witnessLeafIndex, siblingPath] = witness;
      if (witnessLeafIndex !== op.messageLeafIndex) {
        throw new Error(
          `Deposit witness leaf index ${witnessLeafIndex} does not match event leaf index ${op.messageLeafIndex}`,
        );
      }
      deposits.push({
        recipient: op.recipient,
        amount: op.amount,
        messageSecret: op.messageSecret,
        messageLeafIndex: op.messageLeafIndex,
        siblingPath: siblingPath.toTuple(),
      });
    }
  }

  // Spend metadata for nullified notes.
  let spendMetadata: Awaited<ReturnType<SpendMetadataResolver>>[] = [];
  if (collected.nullifiedNotes.length > 0) {
    if (!resolveSpendMetadata) {
      throw new Error(
        `submit: produced ${collected.nullifiedNotes.length} nullified note(s) but no resolveSpendMetadata was supplied`,
      );
    }
    spendMetadata = await Promise.all(collected.nullifiedNotes.map(resolveSpendMetadata));
  }

  // 3. TokenOperation + TEE sign.
  const tokenOperation = await buildTokenOperation(
    node,
    contract.address,
    anchorBlockHeader,
    collected,
    spendMetadata,
    { deposits },
  );
  const signOutput = await signer.signTokenOperation(tokenOperation);
  const { signatures, requiredNullifiers, teeNotes, withdrawalMessageHashes } = signOutput;

  // 4. Build + run the real send.
  // Real signature capsules cover post-squash insertions; dummies cover transient pairs.
  const sigCapsules = await Promise.all(
    tokenOperation.createdNotes.map(async (note, j) => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      const sig = signatures[j];
      return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.rLo, sig.rHi]);
    }),
  );
  const dummyCapsules = await Promise.all(
    collected.squashedTransientNotes.map(async note => {
      const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
      return new Capsule(contract.address, slot, [Fr.zero(), Fr.zero(), Fr.zero(), Fr.zero()]);
    }),
  );

  // `publish_withdrawal` (called from `withdraw`) reads the withdrawal signature from a capsule keyed
  // by the withdraw content hash and emits it in the published withdrawal log, so a third party
  // can finalize on L1 from just the burn tx hash. Source `randomness` from the collected
  // withdrawal effects (in contract-walk order) so the slot the client picks here is the slot
  // the contract's submit-pass `next_randomness` sequence lands on.
  const withdrawalSigCapsules = await Promise.all(
    tokenOperation.withdrawals.map(async (withdrawal, k) => {
      const contentHash = getWithdrawContentHash(withdrawal.l1Recipient, withdrawal.amount, withdrawal.randomness);
      const slot = await poseidon2Hash([WITHDRAWAL_SIGNATURE_CAPSULE_SLOT, contentHash]);
      const sig = signOutput.withdrawalSignatures[k];
      return new Capsule(contract.address, slot, [sig.sLo, sig.sHi, sig.rLo, sig.rHi]);
    }),
  );

  const realCallCapsules = [
    seedCapsule,
    buildStrictModeCapsule(contract.address),
    ...sigCapsules,
    ...dummyCapsules,
    ...withdrawalSigCapsules,
  ];

  const realBatchCalls: ContractFunctionInteraction[] = [resetCall];
  for (const op of operations) {
    realBatchCalls.push(buildOperationCall(contract, op, realCallCapsules));
  }
  realBatchCalls.push(
    contract.methods.publish_da().with({
      capsules: [
        buildTeeNotesCapsule(contract.address, teeNotes),
        buildTeeRequiredNullifiersCapsule(contract.address, requiredNullifiers),
        buildTeeMetadataCapsule(
          contract.address,
          TEEMetadata.fromPublicKey(signer.publicKey, await tokenOperation.anchorBlockHeader.hash()),
        ),
        buildTeeWithdrawalMessageHashesCapsule(contract.address, withdrawalMessageHashes),
      ],
    }),
  );

  const { receipt } = await new BatchCall(wallet, realBatchCalls).send({ from, fee });

  return { receipt, tokenOperation, signOutput };
}
