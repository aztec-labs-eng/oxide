import { Fr, type GrumpkinScalar } from '@aztec/aztec.js/fields';
import { DomainSeparator, L1_TO_L2_MSG_TREE_HEIGHT } from '@aztec/constants';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { EthAddress } from '@aztec/foundation/eth-address';
import type { Tuple } from '@aztec/foundation/serialize';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { CompleteAddress } from '@aztec/stdlib/contract';
import { computeAddress, deriveKeys } from '@aztec/stdlib/keys';
import { AppendOnlyTreeSnapshot } from '@aztec/stdlib/trees';
import { BlockHeader, StateReference } from '@aztec/stdlib/tx';

import {
  computeDepositMessageHash,
  computeSiloedDepositMessageNullifier,
} from '@oxide/oxide-lib/deposit_message_hashing.js';
import { computeSiloedNoteHash, computeWithdrawMessageHash } from '@oxide/oxide-lib/hash.js';
import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type {
  FrozenDepositRefundFinalizationInput,
  FrozenNotesRefundFinalizationInput,
  K1NoteSignature,
  NoteData,
  OutboxWithdrawal,
  PortalContext,
  SecpPublicKey,
  SpentDeposit,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
} from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';

import { buildNoteOperationDigest, buildWithdrawalOperationDigest } from './digest.js';
import { verifyEcdsa } from './libsecp256k1_signer.js';
import { LocalTeeSigner, k1NoteSignatureToRS } from './signer.js';

const portalContext: PortalContext = {
  l1Portal: EthAddress.ZERO,
  l1ChainId: 1n,
  l2Portal: AztecAddress.fromFieldUnsafe(new Fr(1)),
  rollupVersion: 1n,
};

describe('LocalTeeSigner token operations', () => {
  const signer = LocalTeeSigner.random(portalContext);

  const createdNote = (amount: bigint, owner = AztecAddress.ZERO, randomness = Fr.ZERO): NoteData => ({
    amount: new Fr(amount),
    owner,
    randomness,
  });

  const withdrawal = (
    amount: bigint,
    l1Recipient: EthAddress = EthAddress.fromField(new Fr(1)),
    randomness = Fr.ZERO,
  ): OutboxWithdrawal => ({
    l1Recipient,
    amount,
    processorTip: 0n,
    proverTip: 0n,
    randomness,
  });

  const operation = (overrides: Partial<TokenOperation> = {}): TokenOperation => ({
    anchorBlockHeader: BlockHeader.empty(),
    spentNotes: [],
    createdNotes: [],
    deposits: [],
    withdrawals: [],
    ...overrides,
  });

  it('rejects a created note one base-unit over the cap', async () => {
    await expect(
      signer.signTokenOperation(operation({ createdNotes: [createdNote(TX_AMOUNT_CAP + 1n)] })),
    ).rejects.toThrow(/exceeds cap/);
  });

  it('rejects a withdrawal one base-unit over the cap', async () => {
    await expect(
      signer.signTokenOperation(operation({ withdrawals: [withdrawal(TX_AMOUNT_CAP + 1n)] })),
    ).rejects.toThrow(/exceeds cap/);
  });

  it('rejects a deposit one base-unit over the cap', async () => {
    const deposits = await depositFixture([TX_AMOUNT_CAP + 1n]);

    await expect(
      signer.signTokenOperation(
        operation({
          anchorBlockHeader: deposits.anchorBlockHeader,
          deposits: deposits.deposits,
        }),
      ),
    ).rejects.toThrow(/Deposit amount .* exceeds cap/);
  });

  it('signs a created note at exactly the cap when a deposit balances it', async () => {
    const deposits = await depositFixture([TX_AMOUNT_CAP]);
    const output = await signer.signTokenOperation(
      operation({
        anchorBlockHeader: deposits.anchorBlockHeader,
        deposits: deposits.deposits,
        createdNotes: [createdNote(TX_AMOUNT_CAP)],
      }),
    );

    expect(output.signatures).toHaveLength(1);
    expect(output.withdrawalSignatures).toHaveLength(0);
    expectFields(output.requiredNullifiers, deposits.nullifiers);
  });

  it('signs a withdrawal at exactly the cap when a deposit balances it', async () => {
    const deposits = await depositFixture([TX_AMOUNT_CAP]);
    const output = await signer.signTokenOperation(
      operation({
        anchorBlockHeader: deposits.anchorBlockHeader,
        deposits: deposits.deposits,
        withdrawals: [withdrawal(TX_AMOUNT_CAP)],
      }),
    );

    expect(output.signatures).toHaveLength(0);
    expect(output.withdrawalSignatures).toHaveLength(1);
    expectFields(output.requiredNullifiers, deposits.nullifiers);
  });

  it('rejects an operation whose deposited value does not balance outputs', async () => {
    const deposits = await depositFixture([7n]);

    await expect(
      signer.signTokenOperation(
        operation({
          anchorBlockHeader: deposits.anchorBlockHeader,
          deposits: deposits.deposits,
          createdNotes: [createdNote(6n)],
          withdrawals: [withdrawal(2n)],
        }),
      ),
    ).rejects.toThrow(/Balance mismatch: spent=0 deposited=7 created=6 withdrawn=2/);
  });

  it('signs a balanced operation with deposits, created notes, and withdrawals', async () => {
    const deposits = await depositFixture([11n]);
    const output = await signer.signTokenOperation(
      operation({
        anchorBlockHeader: deposits.anchorBlockHeader,
        deposits: deposits.deposits,
        createdNotes: [createdNote(7n, AztecAddress.fromFieldUnsafe(new Fr(2)), new Fr(3))],
        withdrawals: [withdrawal(4n, EthAddress.fromField(new Fr(4)), new Fr(5))],
      }),
    );

    expect(output.signatures).toHaveLength(1);
    expect(output.withdrawalSignatures).toHaveLength(1);
    expectFields(output.requiredNullifiers, deposits.nullifiers);
  });

  it('signs mixed outputs whose aggregate value exceeds the single-output cap', async () => {
    const deposits = await depositFixture([TX_AMOUNT_CAP, TX_AMOUNT_CAP]);
    const output = await signer.signTokenOperation(
      operation({
        anchorBlockHeader: deposits.anchorBlockHeader,
        deposits: deposits.deposits,
        createdNotes: [
          createdNote(TX_AMOUNT_CAP, AztecAddress.fromFieldUnsafe(new Fr(2)), new Fr(11)),
          createdNote(TX_AMOUNT_CAP - 1n, AztecAddress.fromFieldUnsafe(new Fr(3)), new Fr(12)),
        ],
        withdrawals: [withdrawal(1n, EthAddress.fromField(new Fr(5)), new Fr(13))],
      }),
    );

    expect(output.signatures).toHaveLength(2);
    expect(output.withdrawalSignatures).toHaveLength(1);
    expectFields(output.requiredNullifiers, deposits.nullifiers);
  });

  it('produces verifiable signatures over the operation public-input layout', async () => {
    const deposits = await depositFixture([13n]);
    const note = createdNote(8n, AztecAddress.fromFieldUnsafe(new Fr(6)), new Fr(7));
    const outgoing = withdrawal(5n, EthAddress.fromField(new Fr(8)), new Fr(9));
    const op = operation({
      anchorBlockHeader: deposits.anchorBlockHeader,
      deposits: deposits.deposits,
      createdNotes: [note],
      withdrawals: [outgoing],
    });

    const output = await signer.signTokenOperation(op);
    const anchorBlockHash = await op.anchorBlockHeader.hash();
    const noteHash = await computeSiloedNoteHash({ ...note, l2Portal: portalContext.l2Portal });
    const withdrawalMessageHash = computeWithdrawMessageHash(portalContext, outgoing);

    expectFields(output.requiredNullifiers, deposits.nullifiers);
    expectFields(output.teeNotes, [noteHash]);
    expectFields(output.withdrawalMessageHashes, [withdrawalMessageHash]);

    const noteDigest = await buildNoteOperationDigest({
      anchorBlockHash,
      tokenAddress: portalContext.l2Portal,
      requiredNullifiers: output.requiredNullifiers,
      siloedNoteHashes: output.teeNotes,
      withdrawalMessageHashes: output.withdrawalMessageHashes,
      siloedNoteHash: noteHash,
    });
    expect(verifiesK1Signature(output.signatures[0]!, noteDigest, signer.publicKey)).toBe(true);

    const withdrawalDigest = await buildWithdrawalOperationDigest({
      anchorBlockHash,
      tokenAddress: portalContext.l2Portal,
      requiredNullifiers: output.requiredNullifiers,
      siloedNoteHashes: output.teeNotes,
      withdrawalMessageHashes: output.withdrawalMessageHashes,
      messageHash: withdrawalMessageHash,
    });
    expect(verifiesK1Signature(output.withdrawalSignatures[0]!, withdrawalDigest, signer.publicKey)).toBe(true);

    const otherPortalHash = computeWithdrawMessageHash(
      {
        ...portalContext,
        l1Portal: EthAddress.fromField(new Fr(99)),
      },
      outgoing,
    );
    const wrongWithdrawalDigest = await buildWithdrawalOperationDigest({
      anchorBlockHash,
      tokenAddress: portalContext.l2Portal,
      requiredNullifiers: output.requiredNullifiers,
      siloedNoteHashes: output.teeNotes,
      withdrawalMessageHashes: [otherPortalHash],
      messageHash: otherPortalHash,
    });
    expect(verifiesK1Signature(output.withdrawalSignatures[0]!, wrongWithdrawalDigest, signer.publicKey)).toBe(false);
  });

  it('signs an empty operation without producing commitments', async () => {
    const output = await signer.signTokenOperation(operation());

    expect(output.signatures).toHaveLength(0);
    expect(output.withdrawalSignatures).toHaveLength(0);
    expect(output.requiredNullifiers).toHaveLength(0);
    expect(output.teeNotes).toHaveLength(0);
    expect(output.withdrawalMessageHashes).toHaveLength(0);
  });

  it('signs zero-amount notes and commits to their owner and randomness', async () => {
    const owner = AztecAddress.fromFieldUnsafe(new Fr(21));
    const otherOwner = AztecAddress.fromFieldUnsafe(new Fr(22));
    const notes = [
      createdNote(0n, owner, new Fr(31)),
      createdNote(0n, owner, new Fr(32)),
      createdNote(0n, otherOwner, new Fr(31)),
    ];

    const output = await signer.signTokenOperation(operation({ createdNotes: notes }));
    const expectedHashes = await Promise.all(
      notes.map(note => computeSiloedNoteHash({ ...note, l2Portal: portalContext.l2Portal })),
    );

    expect(output.signatures).toHaveLength(notes.length);
    expectFields(output.teeNotes, expectedHashes);
    expect(new Set(output.teeNotes.map(noteHash => noteHash.toString())).size).toBe(notes.length);
  });

  it('rejects duplicate zero-amount notes with the same owner and randomness', async () => {
    const note = createdNote(0n, AztecAddress.fromFieldUnsafe(new Fr(33)), new Fr(34));

    await expect(signer.signTokenOperation(operation({ createdNotes: [note, note] }))).rejects.toThrow(
      /Duplicate tee notes/,
    );
  });

  it('refuses to sign a withdrawal to the zero address', async () => {
    await expect(
      signer.signTokenOperation(operation({ withdrawals: [withdrawal(1n, EthAddress.ZERO)] })),
    ).rejects.toThrow(/l1Recipient is the zero address/);
  });
});

describe('LocalTeeSigner refund recipients', () => {
  const signer = LocalTeeSigner.random(portalContext);

  // The zero-recipient guard is the first statement in each refund signer, so a minimal input with only
  // `l1Recipient` set exercises it without building a full refund witness.
  it('refuses to finalize a frozen-notes refund to the zero address', async () => {
    await expect(
      signer.signFrozenNotesRefundFinalization({
        l1Recipient: EthAddress.ZERO,
      } as unknown as FrozenNotesRefundFinalizationInput),
    ).rejects.toThrow(/Refund l1Recipient is the zero address/);
  });

  it('refuses to finalize a frozen-deposit refund to the zero address', async () => {
    await expect(
      signer.signFrozenDepositRefundFinalization({
        l1Recipient: EthAddress.ZERO,
      } as unknown as FrozenDepositRefundFinalizationInput),
    ).rejects.toThrow(/Refund l1Recipient is the zero address/);
  });

  it('refuses to finalize an unprocessed-deposit refund to the zero address', async () => {
    await expect(
      signer.signUnprocessedDepositRefundFinalization({
        l1Recipient: EthAddress.ZERO,
      } as unknown as UnprocessedDepositRefundFinalizationInput),
    ).rejects.toThrow(/Refund l1Recipient is the zero address/);
  });
});

interface SyntheticOwner {
  completeAddress: CompleteAddress;
  masterNullifierHidingKey: GrumpkinScalar;
}

interface DepositFixture {
  anchorBlockHeader: BlockHeader;
  deposits: SpentDeposit[];
  nullifiers: Fr[];
}

class SparseTree {
  private constructor(
    private readonly height: number,
    private readonly levels: Fr[][],
    private readonly zeroHashes: Fr[],
  ) {}

  static async build(height: number, leaves: Fr[], separator: number): Promise<SparseTree> {
    const hash = (l: Fr, r: Fr) => poseidon2HashWithSeparator([l, r], separator);
    const zeroHashes: Fr[] = [Fr.ZERO];
    for (let i = 0; i < height; i++) {
      zeroHashes.push(await hash(zeroHashes[i]!, zeroHashes[i]!));
    }

    const levels: Fr[][] = [leaves.slice()];
    for (let lvl = 0; lvl < height; lvl++) {
      const cur = levels[lvl]!;
      const next: Fr[] = [];
      for (let i = 0; i * 2 < cur.length; i++) {
        next.push(await hash(cur[i * 2]!, cur[i * 2 + 1] ?? zeroHashes[lvl]!));
      }
      levels.push(next);
    }
    return new SparseTree(height, levels, zeroHashes);
  }

  get root(): Fr {
    return this.levels[this.height]?.[0] ?? this.zeroHashes[this.height]!;
  }

  siblingPath<N extends number>(leafIndex: number): Tuple<Fr, N> {
    if (leafIndex < 0 || leafIndex >= this.levels[0]!.length) {
      throw new Error(`leaf index ${leafIndex} out of range [0, ${this.levels[0]!.length})`);
    }

    const path: Fr[] = [];
    let idx = leafIndex;
    for (let lvl = 0; lvl < this.height; lvl++) {
      path.push(this.levels[lvl]![idx ^ 1] ?? this.zeroHashes[lvl]!);
      idx >>= 1;
    }
    return path as Tuple<Fr, N>;
  }
}

async function depositFixture(amounts: bigint[]): Promise<DepositFixture> {
  const recipients = await Promise.all(amounts.map(() => makeSyntheticOwner()));
  const salts = amounts.map((_, i) => new Fr(i + 1));
  const messageHashes = await Promise.all(
    recipients.map((recipient, i) =>
      computeDepositMessageHash(portalContext, {
        sharedSecretSalt: salts[i]!,
        recipient: recipient.completeAddress.address,
        amount: amounts[i]!,
        messageLeafIndex: new Fr(i),
      }),
    ),
  );
  const tree = await SparseTree.build(L1_TO_L2_MSG_TREE_HEIGHT, messageHashes, DomainSeparator.MERKLE_HASH);
  const anchorBlockHeader = depositAnchorBlockHeader(tree.root, amounts.length);

  const deposits = recipients.map((recipient, i) => ({
    recipient: recipient.completeAddress.address,
    recipientAddressPreimage: recipient.completeAddress,
    masterNullifierHidingKey: recipient.masterNullifierHidingKey,
    amount: amounts[i]!,
    sharedSecretSalt: salts[i]!,
    messageLeafIndex: BigInt(i),
    siblingPath: tree.siblingPath<typeof L1_TO_L2_MSG_TREE_HEIGHT>(i),
  }));
  const nullifiers = await Promise.all(
    deposits.map((deposit, i) =>
      computeSiloedDepositMessageNullifier(portalContext.l2Portal, messageHashes[i]!, deposit.masterNullifierHidingKey),
    ),
  );

  return { anchorBlockHeader, deposits, nullifiers };
}

async function makeSyntheticOwner(): Promise<SyntheticOwner> {
  const { masterNullifierHidingSecretKey, publicKeys } = await deriveKeys(Fr.random());
  const partialAddress = Fr.random();
  const address = await computeAddress(publicKeys, partialAddress);
  return {
    completeAddress: await CompleteAddress.create(address, publicKeys, partialAddress),
    masterNullifierHidingKey: masterNullifierHidingSecretKey,
  };
}

function depositAnchorBlockHeader(l1ToL2Root: Fr, nextAvailableLeafIndex: number): BlockHeader {
  const emptyState = StateReference.empty();
  return BlockHeader.empty({
    state: new StateReference(new AppendOnlyTreeSnapshot(l1ToL2Root, nextAvailableLeafIndex), emptyState.partial),
  });
}

function verifiesK1Signature(signature: K1NoteSignature, digest: Fr, publicKey: SecpPublicKey): boolean {
  const { r, s } = k1NoteSignatureToRS(signature);
  const rs = Buffer.concat([r.toBuffer(), s.toBuffer()]);
  const uncompressedPublicKey = Buffer.concat([Buffer.from([0x04]), publicKey.x.toBuffer(), publicKey.y.toBuffer()]);
  return verifyEcdsa(rs, digest.toBuffer(), uncompressedPublicKey);
}

function expectFields(actual: Fr[], expected: Fr[]): void {
  expect(actual.map(field => field.toString())).toEqual(expected.map(field => field.toString()));
}
