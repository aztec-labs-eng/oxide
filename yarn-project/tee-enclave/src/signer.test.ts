import { Fr } from '@aztec/aztec.js/fields';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { BlockHeader } from '@aztec/stdlib/tx';

import { TX_AMOUNT_CAP } from '@oxide/oxide-lib/oxide_constants.gen.js';
import type { NoteData, OutboxWithdrawal, PortalContext, TokenOperation } from '@oxide/oxide-lib/types.js';

import { describe, expect, it } from '@jest/globals';

import { LocalTeeSigner } from './signer.js';

// TODO(GK-753): expand coverage beyond the cap gate (balance conservation, deposits, signature output, edge cases).
// https://linear.app/aztec-labs/issue/GK-753/expand-localteesigner-unit-test-coverage
describe('LocalTeeSigner cap enforcement', () => {
  const portalContext: PortalContext = {
    l1Portal: EthAddress.ZERO,
    l1ChainId: 1n,
    l2Portal: AztecAddress.fromField(new Fr(1)),
    rollupVersion: 1n,
  };
  const signer = LocalTeeSigner.random(portalContext);

  const createdNote = (amount: bigint): NoteData => ({
    amount: new Fr(amount),
    owner: AztecAddress.ZERO,
    randomness: Fr.ZERO,
  });

  const withdrawal = (amount: bigint): OutboxWithdrawal => ({
    l1Recipient: EthAddress.ZERO,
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
});
