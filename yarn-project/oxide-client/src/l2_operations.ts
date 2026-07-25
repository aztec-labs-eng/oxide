import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AuthWitness } from '@aztec/aztec.js/authorization';
import {
  BatchCall,
  type Contract,
  type ContractFunctionInteraction,
  toSimulateOptions,
} from '@aztec/aztec.js/contracts';
import type { FeePaymentMethod } from '@aztec/aztec.js/fee';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { Capsule, type TxReceipt } from '@aztec/stdlib/tx';

import type { DepositClaim, SignTokenOperationOutput, TeeSigner, TokenOperation } from '@oxide/oxide-lib/types.js';
import { TEEMetadata } from '@oxide/oxide-lib/types.js';

import {
  buildNoteSignatureCapsule,
  buildSeedCapsule,
  buildStrictModeCapsule,
  buildTeeMetadataCapsule,
  buildTeeNotesCapsule,
  buildTeeRequiredNullifiersCapsule,
  buildTeeWithdrawalMessageHashesCapsule,
  buildWithdrawalSignatureCapsule,
} from './capsules.js';
import {
  type ClaimantMetadataResolver,
  type SpendMetadataResolver,
  buildTokenOperation,
  collectTokenEffects,
} from './token_operations_collector.js';

export interface L2SubmitContext {
  wallet: Wallet;
  node: AztecNode;
  /** Absent → the sender pays from its own fee-juice balance. */
  paymentMethod?: FeePaymentMethod;
}

/** One contract call within a submission's operation list; each variant names an `OxideToken` method. */
export type Operation =
  | {
      kind: 'transfer';
      from: AztecAddress;
      to: AztecAddress;
      amount: bigint;
      authwitNonce?: Fr;
    }
  | {
      kind: 'withdraw';
      from: AztecAddress;
      l1Recipient: EthAddress;
      amount: bigint;
      processorTip: bigint;
      proverTip: bigint;
      authwitNonce?: Fr;
    };

export interface SubmitResult {
  receipt: TxReceipt;
  /** Fully hydrated operation that was handed to the TEE. */
  tokenOperation: TokenOperation;
  signOutput: SignTokenOperationOutput;
}

function buildOperationCall(
  contract: Contract,
  op: Operation,
  authwitNonce: Fr,
  capsules: Capsule[],
  authWitnesses: AuthWitness[] = [],
): ContractFunctionInteraction {
  switch (op.kind) {
    case 'transfer':
      return contract.methods.transfer(op.from, op.to, op.amount, authwitNonce).with({ capsules, authWitnesses });
    case 'withdraw':
      return contract.methods
        .withdraw(op.from, op.l1Recipient, op.amount, op.processorTip, op.proverTip, authwitNonce)
        .with({ capsules, authWitnesses });
  }
}

/** Build, simulate, sign, and submit a batched operation against one token as a single tx. */
export async function submit(
  ctx: L2SubmitContext,
  from: AztecAddress,
  args: {
    contract: Contract;
    signer: TeeSigner;
    operations: Operation[];
    resolveSpendMetadata?: SpendMetadataResolver;
    resolveClaimantMetadata?: ClaimantMetadataResolver;
  },
): Promise<SubmitResult> {
  const { contract, signer, operations, resolveSpendMetadata, resolveClaimantMetadata } = args;
  if (operations.length === 0) {
    throw new Error('submit called with no operations');
  }
  const { wallet, node, paymentMethod } = ctx;
  const fee = paymentMethod ? { paymentMethod } : undefined;

  // Per-op authwit nonces are fixed up front: the witness signs the exact call args, so the sim and real
  // passes must share them.
  const authwitNonces = operations.map(op => (op.from.equals(from) ? Fr.zero() : (op.authwitNonce ?? Fr.random())));
  // Delegated owners' private state (account keys, notes) must be accessible while their account contracts
  // validate the authwits and their notes are spent.
  const additionalScopes = [
    ...new Map(operations.filter(op => !op.from.equals(from)).map(op => [op.from.toString(), op.from])).values(),
  ];
  const authWitnesses: AuthWitness[][] = await Promise.all(
    operations.map(async (op, i) => {
      if (op.from.equals(from)) {
        return [];
      }
      const call = await buildOperationCall(contract, op, authwitNonces[i], []).getFunctionCall();
      return [await wallet.createAuthWit(op.from, { caller: from, call })];
    }),
  );

  const seedCapsule = buildSeedCapsule(contract.address);

  const simBatchCalls: ContractFunctionInteraction[] = [];
  operations.forEach((op, i) => {
    simBatchCalls.push(buildOperationCall(contract, op, authwitNonces[i], [seedCapsule], authWitnesses[i]));
  });

  const simPayload = await new BatchCall(wallet, simBatchCalls).request({ fee });
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from, fee, additionalScopes }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const anchorBlockHash = await anchorBlockHeader.hash();

  const collected = await collectTokenEffects(contract.address, simResult.offchainEffects);

  const deposits: DepositClaim[] = [];
  if (collected.claims.length > 0 && !resolveClaimantMetadata) {
    throw new Error(
      `submit: produced ${collected.claims.length} deposit claim(s) but no resolveClaimantMetadata was supplied`,
    );
  }
  for (const claim of collected.claims) {
    const witness = await node.getL1ToL2MessageMembershipWitness(anchorBlockHash, claim.messageHash);
    if (!witness) {
      throw new Error(`No L1->L2 membership witness for deposit message ${claim.messageHash}`);
    }
    const [witnessLeafIndex, siblingPath] = witness;
    if (witnessLeafIndex !== claim.inboxIndex) {
      throw new Error(
        `Deposit witness leaf index ${witnessLeafIndex} does not match claim effect leaf index ${claim.inboxIndex}`,
      );
    }
    const claimant = await resolveClaimantMetadata!(claim.recipient);
    deposits.push({
      recipient: claim.recipient,
      recipientAddressPreimage: claimant.ownerAddressPreimage,
      masterNullifierHidingKey: claimant.masterNullifierHidingKey,
      amount: claim.amount,
      sharedSecretSalt: claim.sharedSecretSalt,
      messageLeafIndex: claim.inboxIndex,
      siblingPath: siblingPath.toTuple(),
    });
  }

  let spendMetadata: Awaited<ReturnType<SpendMetadataResolver>>[] = [];
  if (collected.nullifiedNotes.length > 0) {
    if (!resolveSpendMetadata) {
      throw new Error(
        `submit: produced ${collected.nullifiedNotes.length} nullified note(s) but no resolveSpendMetadata was supplied`,
      );
    }
    spendMetadata = await Promise.all(collected.nullifiedNotes.map(resolveSpendMetadata));
  }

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

  // Real signature capsules cover post-squash insertions; dummies cover transient pairs.
  const sigCapsules = await Promise.all(
    tokenOperation.createdNotes.map((note, j) =>
      buildNoteSignatureCapsule(contract.address, note.randomness, signatures[j]),
    ),
  );
  const dummyCapsules = await Promise.all(
    collected.squashedTransientNotes.map(note =>
      buildNoteSignatureCapsule(contract.address, note.randomness, {
        sLo: Fr.zero(),
        sHi: Fr.zero(),
        rLo: Fr.zero(),
        rHi: Fr.zero(),
      }),
    ),
  );

  // `randomness` comes from the collected withdrawal effects, in contract-walk order, so the capsule slot the
  // client picks is the one the contract's submit-pass `next_randomness` sequence lands on.
  const withdrawalSigCapsules = await Promise.all(
    tokenOperation.withdrawals.map((withdrawal, k) =>
      buildWithdrawalSignatureCapsule(contract.address, withdrawal, signOutput.withdrawalSignatures[k]),
    ),
  );

  const realCallCapsules = [
    seedCapsule,
    buildStrictModeCapsule(contract.address),
    ...sigCapsules,
    ...dummyCapsules,
    ...withdrawalSigCapsules,
  ];

  const realBatchCalls: ContractFunctionInteraction[] = [];
  operations.forEach((op, i) => {
    realBatchCalls.push(buildOperationCall(contract, op, authwitNonces[i], realCallCapsules, authWitnesses[i]));
  });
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

  const { receipt } = await new BatchCall(wallet, realBatchCalls).send({ from, fee, additionalScopes });

  return { receipt, tokenOperation, signOutput };
}
