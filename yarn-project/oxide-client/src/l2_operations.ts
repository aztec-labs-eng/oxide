import type { AztecAddress, EthAddress } from '@aztec/aztec.js/addresses';
import type { AuthWitness } from '@aztec/aztec.js/authorization';
import {
  BatchCall,
  type Contract,
  type ContractFunctionInteraction,
  toSimulateOptions,
} from '@aztec/aztec.js/contracts';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';
import { Capsule, type TxReceipt } from '@aztec/stdlib/tx';

import type { ContractArtifact } from '@aztec/stdlib/abi';

import type { SignTokenOperationOutput, SpentDeposit, TeeSigner, TokenOperation } from '@oxide/oxide-lib/types.js';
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
  type DepositSpendMetadataResolver,
  type SpendMetadataResolver,
  buildTokenOperation,
  collectTokenEffects,
} from './token_operations_collector.js';

/**
 * Wallet + node context shared across submissions. Every tx is paid by its sender from its own
 * fee-juice balance, so there is no payment method to thread.
 */
export interface L2SubmitContext {
  wallet: Wallet;
  node: AztecNode;
}

/**
 * One contract call within a submission's operation list. Each variant maps to exactly one
 * `OxideTokenContract` method; the portal assertions (deposits, withdrawals) the TEE balance
 * invariant checks are inferred from the variants present.
 */
export type Operation =
  | {
      kind: 'transfer';
      from: AztecAddress;
      to: AztecAddress;
      amount: bigint;
      /**
       * Opaque app-defined blob of `getTransferMetaLen` fields, delivered to the recipient in the Transfer event and
       * passed through uninterpreted; absent → all-zero blob.
       */
      meta?: Fr[];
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
  /** Fully hydrated and signed operation for this token (notes, withdrawals, deposits, etc.). */
  tokenOperation: TokenOperation;
  /** TEE signatures, indexed in operation order. */
  signOutput: SignTokenOperationOutput;
}

/**
 * The transfer meta blob's field count, read from the contract ABI. The arity is derived in Noir from the protocol's
 * private-event capacity, so the artifact is the source of truth and a mirrored constant could silently drift.
 */
export function getTransferMetaLen(artifact: ContractArtifact): number {
  const meta = artifact.functions.find(f => f.name === 'transfer')?.parameters.find(p => p.name === 'meta');
  if (meta?.type.kind !== 'array') {
    throw new Error('transfer(meta) array parameter not found in contract artifact');
  }
  return meta.type.length;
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
      return contract.methods
        .transfer(
          op.from,
          op.to,
          op.amount,
          op.meta ?? Array(getTransferMetaLen(contract.artifact)).fill(Fr.ZERO),
          authwitNonce,
        )
        .with({ capsules, authWitnesses });
    case 'withdraw':
      return contract.methods
        .withdraw(op.from, op.l1Recipient, op.amount, op.processorTip, op.proverTip, authwitNonce)
        .with({ capsules, authWitnesses });
  }
}

/**
 * Build, simulate, sign, and submit a batched operation against one token as a single tx.
 */
export async function submit(
  ctx: L2SubmitContext,
  from: AztecAddress,
  args: {
    contract: Contract;
    signer: TeeSigner;
    operations: Operation[];
    resolveSpendMetadata?: SpendMetadataResolver;
    resolveDepositSpendMetadata?: DepositSpendMetadataResolver;
  },
): Promise<SubmitResult> {
  const { contract, signer, operations, resolveSpendMetadata, resolveDepositSpendMetadata } = args;
  if (operations.length === 0) {
    throw new Error('submit called with no operations');
  }
  const { wallet, node } = ctx;

  // Per-op authwit nonces are fixed up front: the witness signs the exact call args, so the sim and real
  // passes must share them.
  const authwitNonces = operations.map(op => (op.from.equals(from) ? Fr.zero() : (op.authwitNonce ?? Fr.random())));
  // Delegated owners' private state (account keys, notes) must be accessible while their account contracts
  // validate the authwits and their notes are spent.
  const additionalScopes = [
    ...new Map(operations.filter(op => !op.from.equals(from)).map(op => [op.from.toString(), op.from])).values(),
  ];
  // One witness per delegated op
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

  // 1. Build + run simulation.
  const simBatchCalls: ContractFunctionInteraction[] = [];
  operations.forEach((op, i) => {
    simBatchCalls.push(buildOperationCall(contract, op, authwitNonces[i], [seedCapsule], authWitnesses[i]));
  });

  const simPayload = await new BatchCall(wallet, simBatchCalls).request();
  const simResult = await wallet.simulateTx(simPayload, toSimulateOptions({ from, additionalScopes }));
  const anchorBlockHeader = simResult.publicInputs.constants.anchorBlockHeader;
  const anchorBlockHash = await anchorBlockHeader.hash();

  // 2. Effects collection (filters offchain effects by contract address).
  const collected = await collectTokenEffects(contract.address, simResult.offchainEffects);

  const deposits: SpentDeposit[] = [];
  if (collected.deposits.length > 0 && !resolveDepositSpendMetadata) {
    throw new Error(
      `submit: produced ${collected.deposits.length} deposit spend(s) but no resolveDepositSpendMetadata was supplied`,
    );
  }
  for (const spent of collected.deposits) {
    const witness = await node.getL1ToL2MessageMembershipWitness(anchorBlockHash, spent.messageHash);
    if (!witness) {
      throw new Error(`No L1->L2 membership witness for deposit message ${spent.messageHash}`);
    }
    const [witnessLeafIndex, siblingPath] = witness;
    if (witnessLeafIndex !== spent.inboxIndex) {
      throw new Error(
        `Deposit witness leaf index ${witnessLeafIndex} does not match deposit effect leaf index ${spent.inboxIndex}`,
      );
    }
    const metadata = await resolveDepositSpendMetadata!(spent.recipient);
    deposits.push({
      recipient: spent.recipient,
      recipientAddressPreimage: metadata.ownerAddressPreimage,
      masterNullifierHidingKey: metadata.masterNullifierHidingKey,
      amount: spent.amount,
      sharedSecretSalt: spent.sharedSecretSalt,
      messageLeafIndex: spent.inboxIndex,
      siblingPath: siblingPath.toTuple(),
    });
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

  // `publish_withdrawal` (called from `withdraw`) reads the withdrawal signature from a capsule keyed
  // by the withdraw content hash and emits it in the published withdrawal log, so a third party
  // can finalize on L1 from just the burn tx hash. Source `randomness` from the collected
  // withdrawal effects (in contract-walk order) so the slot the client picks here is the slot
  // the contract's submit-pass `next_randomness` sequence lands on.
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

  const { receipt } = await new BatchCall(wallet, realBatchCalls).send({ from, additionalScopes });

  return { receipt, tokenOperation, signOutput };
}
