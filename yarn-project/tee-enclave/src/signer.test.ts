import { Fr } from '@aztec/aztec.js/fields';
import { Buffer32 } from '@aztec/foundation/buffer';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHeader } from '@aztec/stdlib/tx';

import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type {
  FrozenDepositRefundFinalizationInput,
  FrozenNotesRefundFinalizationInput,
  NoteData,
  OutboxWithdrawal,
  PortalContext,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
} from '@oxide/oxide-lib/types.js';

import { describe, expect, it, jest } from '@jest/globals';

import { SignatureBudget } from './signature_budget.js';
import { LocalTeeSigner } from './signer.js';

const portalContext: PortalContext = {
  l1Portal: EthAddress.ZERO,
  l1ChainId: 1n,
  l2Portal: AztecAddress.fromFieldUnsafe(new Fr(1)),
  rollupVersion: 1n,
};

const createdNote = (amount: bigint, randomness = Fr.ZERO): NoteData => ({
  amount: new Fr(amount),
  owner: AztecAddress.ZERO,
  randomness,
});

const withdrawal = (amount: bigint, l1Recipient: EthAddress = EthAddress.fromField(new Fr(1))): OutboxWithdrawal => ({
  l1Recipient,
  amount,
  processorTip: 0n,
  proverTip: 0n,
  randomness: Fr.ZERO,
});

const operation = (overrides: Partial<TokenOperation>): TokenOperation => ({
  anchorBlockHeader: BlockHeader.empty(),
  spentNotes: [],
  createdNotes: [],
  deposits: [],
  withdrawals: [],
  ...overrides,
});

// TODO(GK-753): expand coverage beyond the cap gate (balance conservation, deposits, signature output, edge cases).
// https://linear.app/aztec-labs/issue/GK-753/expand-localteesigner-unit-test-coverage
describe('LocalTeeSigner cap enforcement', () => {
  const signer = LocalTeeSigner.random(portalContext);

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

  it('passes the cap gate for a created note at exactly the cap', async () => {
    await expect(signer.signTokenOperation(operation({ createdNotes: [createdNote(TX_AMOUNT_CAP)] }))).rejects.toThrow(
      /Balance mismatch/,
    );
  });

  it('passes the cap gate for a withdrawal at exactly the cap', async () => {
    await expect(signer.signTokenOperation(operation({ withdrawals: [withdrawal(TX_AMOUNT_CAP)] }))).rejects.toThrow(
      /Balance mismatch/,
    );
  });

  it('refuses to sign a withdrawal to the zero address', async () => {
    await expect(
      signer.signTokenOperation(operation({ withdrawals: [withdrawal(1n, EthAddress.ZERO)] })),
    ).rejects.toThrow(/l1Recipient is the zero address/);
  });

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

describe('LocalTeeSigner signature budget', () => {
  // Zero-amount notes/withdrawals pass the balance invariant (0 == 0) without witnesses, so signing is reached.
  const zeroSumOperation = (notes: number, withdrawals_ = 0) =>
    operation({
      createdNotes: Array.from({ length: notes }, (_, i) => createdNote(0n, new Fr(i + 1))),
      withdrawals: Array.from({ length: withdrawals_ }, () => withdrawal(0n)),
    });

  it('decrements one unit per signature produced', async () => {
    const budget = new SignatureBudget(10);
    const signer = new LocalTeeSigner(Buffer32.random(), portalContext, budget);
    const output = await signer.signTokenOperation(zeroSumOperation(2, 1));
    expect(output.signatures).toHaveLength(2);
    expect(output.withdrawalSignatures).toHaveLength(1);
    expect(budget.remaining()).toBe(7);
  });

  it('rejects mid-operation when the budget runs out', async () => {
    const onExhausted = jest.fn();
    const budget = new SignatureBudget(2, undefined, onExhausted);
    const signer = new LocalTeeSigner(Buffer32.random(), portalContext, budget);
    await expect(signer.signTokenOperation(zeroSumOperation(3))).rejects.toThrow(/signature budget exhausted/);
    expect(onExhausted).toHaveBeenCalledTimes(1);
    expect(budget.remaining()).toBe(0);
  });

  it('shares the budget with clones made via withPortalContext', async () => {
    const budget = new SignatureBudget(10);
    const signer = new LocalTeeSigner(Buffer32.random(), portalContext, budget);
    const clone = signer.withPortalContext({ ...portalContext, rollupVersion: 2n });
    await clone.signTokenOperation(zeroSumOperation(1));
    expect(budget.remaining()).toBe(9);
  });

  it('signs without limit when no budget is given', async () => {
    const signer = LocalTeeSigner.random(portalContext);
    const output = await signer.signTokenOperation(zeroSumOperation(2));
    expect(output.signatures).toHaveLength(2);
  });
});
