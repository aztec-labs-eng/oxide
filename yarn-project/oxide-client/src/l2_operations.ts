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

import { getWithdrawContentHash } from '@oxide/tee/oxide/content_hash.js';
import type {
  DepositClaim,
  OutboxExit,
  SignTokenOperationOutput,
  TeeSigner,
  TokenOperation,
} from '@oxide/tee/types.js';
import { TEEMetadata } from '@oxide/tee/types.js';

import {
  NOTE_SIGNATURE_CAPSULE_SLOT,
  WITHDRAWAL_SIGNATURE_CAPSULE_SLOT,
  buildSeedCapsule,
  buildStrictModeCapsule,
  buildTeeExitMessageHashesCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
} from './capsules.js';
import { type SpendMetadataResolver, buildTokenOperation, collectTokenEffects } from './token_operations_collector.js';

/**
 * Wallet + node + fee context shared across all tokens in a submission. Per-token plumbing
 * (contract handle, TEE signer, spend-metadata resolver) lives on {@link TokenOperations}.
 */
export interface L2SubmitContext {
  wallet: Wallet;
  node: AztecNode;
  paymentMethod?: SponsoredFeePaymentMethod;
}

/**
 * One contract call within a token's operation list. Each variant maps to exactly one
 * `AssertedTokenContract` method on the token's contract; the bridge assertions (deposits,
 * exits) the TEE balance invariant checks are inferred from the variants present.
 */
export type Operation =
  | {
      kind: 'claim';
      /** L2 account that receives the minted note. */
      recipient: AztecAddress;
      amount: bigint;
      sharedSecret: Fr;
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

/**
 * Everything `submit` needs about one token: which contract, which TEE signs for it, the
 * operations to run on it, and how to hydrate any nullified-note spend metadata.
 *
 * Multiple `TokenOperations` can be passed to a single `submit` call to operate on more than
 * one token in one tx — each token's effects are collected, signed, and DA-published
 * independently using its own TEE; the wallet, anchor block, and tx sender are shared.
 */
export interface TokenOperations {
  contract: Contract;
  signer: TeeSigner;
  operations: Operation[];
  /** Resolves a nullification effect into the spend metadata the TEE needs. Optional — only
   *  required when the simulated batch produces at least one nullification (e.g. transfer or
   *  withdraw spends an existing note). A claim-only batch can omit it; `submit` throws a clear
   *  error if a nullification shows up without a resolver. */
  resolveSpendMetadata?: SpendMetadataResolver;
}

export interface TokenSubmitResult {
  /** The address of the token contract this result belongs to (= `tokenOperations[i].contract.address`). */
  contractAddress: AztecAddress;
  /** The fully hydrated and signed operation for this token (notes, exits, deposits, etc.). */
  tokenOperation: TokenOperation;
  /** This token's TEE signatures, indexed in operation order. */
  signOutput: SignTokenOperationOutput;
}

export interface SubmitResult {
  receipt: TxReceipt;
  /** One entry per token in `tokenOperations`, in the same order. */
  perToken: TokenSubmitResult[];
}

function buildOperationCall(contract: Contract, op: Operation, capsules: Capsule[]): ContractFunctionInteraction {
  switch (op.kind) {
    case 'claim':
      return contract.methods
        .claim(op.recipient, op.amount, op.sharedSecret, new Fr(op.messageLeafIndex))
        .with({ capsules });
    case 'transfer':
      return contract.methods.transfer_private_to_private(op.from, op.to, op.amount, 0).with({ capsules });
    case 'withdraw':
      return contract.methods.withdraw(op.from, op.l1Recipient, op.amount).with({ capsules });
  }
}

/**
 * Build, simulate, sign, and submit a batched operation across one or more tokens as a single
 * tx with `from` as the sender. Every `transfer`/`withdraw` in every token's operations must
 * have its `from` field equal to that sender (the contract enforces `from == msg_sender()`);
 * `claim`'s `recipient` is unconstrained.
 *
 * Per-token pipeline (run together inside one simulation / one send):
 *   1. `[reset_note_index, ...opSim]` per token, all concatenated into one simulation.
 *   2. `collectTokenEffects` runs per token (filtering offchainEffects by contract address) and
 *      squashes same-tx / same-phase create+nullify pairs. Squashed insertions need dummy
 *      signature capsules so strict-mode `load_signature` doesn't trip.
 *   3. Per-token `buildTokenOperation` + TEE sign.
 *   4. `[reset_note_index, ...opReal, publish_da]` per token, all concatenated into one send.
 *      Each token's calls carry its own seed capsule, strict-mode capsule, real signature
 *      capsules, and dummy capsules for transient insertions.
 */
export async function submit(
  ctx: L2SubmitContext,
  from: AztecAddress,
  tokenOperations: TokenOperations[],
): Promise<SubmitResult> {
  if (tokenOperations.length === 0) {
    throw new Error('submit called with no tokens');
  }
  for (const t of tokenOperations) {
    if (t.operations.length === 0) {
      throw new Error(`submit: token ${t.contract.address} has no operations`);
    }
    for (const op of t.operations) {
      if ((op.kind === 'transfer' || op.kind === 'withdraw') && !op.from.equals(from)) {
        throw new Error(
          `Operation ${op.kind} on token ${t.contract.address}: from (${op.from}) must equal the batch sender (${from})`,
        );
      }
    }
  }

  const { wallet, node, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  // Per-token initial state used in both phases.
  const seedCapsules = tokenOperations.map(t => buildSeedCapsule(t.contract.address));
  const resetCalls = tokenOperations.map(t => t.contract.methods.reset_note_index());

  // 1. Build + run simulation across all tokens.
  const simBatchCalls: ContractFunctionInteraction[] = [];
  tokenOperations.forEach((t, i) => {
    simBatchCalls.push(resetCalls[i]);
    for (const op of t.operations) {
      simBatchCalls.push(buildOperationCall(t.contract, op, [seedCapsules[i]]));
    }
  });

  const simPayload = await new BatchCall(wallet, simBatchCalls).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from, fee }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const anchorBlockHash = await anchorBlockHeader.hash();

  // 2. Per-token effects collection (filters offchain effects by contract address).
  const perTokenCollected = tokenOperations.map(t =>
    collectTokenEffects(t.contract.address, simResult.offchainEffects),
  );

  // Per-token bridge assertions: claims need an inbox membership witness; withdraws flatten
  // straight into the exit list.
  const perTokenAssertions = await Promise.all(
    tokenOperations.map(async t => {
      const deposits: DepositClaim[] = [];
      const exits: OutboxExit[] = [];
      for (const op of t.operations) {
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
            sharedSecret: op.sharedSecret,
            messageLeafIndex: op.messageLeafIndex,
            siblingPath: siblingPath.toTuple(),
          });
        } else if (op.kind === 'withdraw') {
          exits.push({ l1Recipient: op.l1Recipient, amount: op.amount });
        }
      }
      return { deposits, exits };
    }),
  );

  // Per-token spend metadata for nullified notes.
  const perTokenSpendMetadata = await Promise.all(
    tokenOperations.map(async (t, i) => {
      const nullifiedNotes = perTokenCollected[i].nullifiedNotes;
      if (nullifiedNotes.length === 0) {
        return [];
      }
      if (!t.resolveSpendMetadata) {
        throw new Error(
          `submit: token ${t.contract.address} produced ${nullifiedNotes.length} nullified note(s) but no resolveSpendMetadata was supplied`,
        );
      }
      return await Promise.all(nullifiedNotes.map(t.resolveSpendMetadata));
    }),
  );

  // 3. Per-token TokenOperation + TEE sign.
  const perTokenOperation = await Promise.all(
    tokenOperations.map((t, i) =>
      buildTokenOperation(
        node,
        t.contract.address,
        anchorBlockHeader,
        perTokenCollected[i],
        perTokenSpendMetadata[i],
        perTokenAssertions[i],
      ),
    ),
  );
  const perTokenSignOutput = await Promise.all(
    tokenOperations.map((t, i) => t.signer.signTokenOperation(perTokenOperation[i])),
  );

  // 4. Build + run the real send across all tokens.
  const realBatchCalls: ContractFunctionInteraction[] = [];
  for (let i = 0; i < tokenOperations.length; i++) {
    const t = tokenOperations[i];
    const collected = perTokenCollected[i];
    const tokenOp = perTokenOperation[i];
    const tokenSignOutput = perTokenSignOutput[i];
    const { signatures, requiredNullifiers, teeNotes, exitMessageHashes } = tokenSignOutput;

    // Real signature capsules cover post-squash insertions; dummies cover transient pairs.
    const sigCapsules = await Promise.all(
      tokenOp.createdNotes.map(async (note, j) => {
        const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
        const sig = signatures[j];
        return new Capsule(t.contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
      }),
    );
    const dummyCapsules = await Promise.all(
      collected.squashedTransientNotes.map(async note => {
        const slot = await poseidon2Hash([NOTE_SIGNATURE_CAPSULE_SLOT, note.randomness]);
        return new Capsule(t.contract.address, slot, [Fr.zero(), Fr.zero(), Fr.zero(), Fr.zero()]);
      }),
    );

    // `publish_withdrawal` (called from `withdraw`) reads the exit signature from a capsule
    // keyed by the withdraw content hash and emits it in the public withdrawal log, so a third
    // party can finalize on L1 from just the burn tx hash. Exit signatures are emitted by the
    // TEE in the same order as the withdraw operations in `t.operations`.
    const withdrawOps = t.operations.filter(
      (op): op is Extract<Operation, { kind: 'withdraw' }> => op.kind === 'withdraw',
    );
    const withdrawalSigCapsules = await Promise.all(
      withdrawOps.map(async (op, k) => {
        const contentHash = getWithdrawContentHash(op.l1Recipient, op.amount);
        const slot = await poseidon2Hash([WITHDRAWAL_SIGNATURE_CAPSULE_SLOT, contentHash]);
        const sig = tokenSignOutput.exitSignatures[k];
        return new Capsule(t.contract.address, slot, [sig.sLo, sig.sHi, sig.eLo, sig.eHi]);
      }),
    );

    const realCallCapsules = [
      seedCapsules[i],
      buildStrictModeCapsule(t.contract.address),
      ...sigCapsules,
      ...dummyCapsules,
      ...withdrawalSigCapsules,
    ];

    realBatchCalls.push(resetCalls[i]);
    for (const op of t.operations) {
      realBatchCalls.push(buildOperationCall(t.contract, op, realCallCapsules));
    }
    realBatchCalls.push(
      t.contract.methods.publish_da().with({
        capsules: [
          buildTeeNotesCapsule(t.contract.address, teeNotes),
          buildTeeRequiredNullifiersCapsule(t.contract.address, requiredNullifiers),
          buildTeeMetadataCapsule(
            t.contract.address,
            new TEEMetadata(t.signer.publicKey.x, t.signer.publicKey.y, await tokenOp.anchorBlockHeader.hash()),
          ),
          buildTeeExitMessageHashesCapsule(t.contract.address, exitMessageHashes),
        ],
      }),
    );
  }

  const { receipt } = await new BatchCall(wallet, realBatchCalls).send({ from, fee });

  return {
    receipt,
    perToken: tokenOperations.map((t, i) => ({
      contractAddress: t.contract.address,
      tokenOperation: perTokenOperation[i],
      signOutput: perTokenSignOutput[i],
    })),
  };
}
