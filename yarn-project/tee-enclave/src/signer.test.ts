import { Fr } from '@aztec/aztec.js/fields';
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

import { describe, expect, it } from '@jest/globals';

import { LocalTeeSigner } from './signer.js';

// TODO(GK-753): expand coverage beyond the cap gate (balance conservation, deposits, signature output, edge cases).
// https://linear.app/aztec-labs/issue/GK-753/expand-localteesigner-unit-test-coverage
describe('LocalTeeSigner cap enforcement', () => {
  const portalContext: PortalContext = {
    l1Portal: EthAddress.ZERO,
    l1ChainId: 1n,
    l2Portal: AztecAddress.fromFieldUnsafe(new Fr(1)),
    rollupVersion: 1n,
  };
  const signer = LocalTeeSigner.random(portalContext);

  const createdNote = (amount: bigint): NoteData => ({
    amount: new Fr(amount),
    owner: AztecAddress.ZERO,
    randomness: Fr.ZERO,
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
