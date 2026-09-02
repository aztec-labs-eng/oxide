/**
 * The pre-broadcast drift check: that `describeAccountingEffects` separates a drifted spend from the
 * signed one, and that `withProvenTxGuard` aborts the send at the proving seam instead of broadcasting.
 */
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { TxHash, type TxProvingResult } from '@aztec/stdlib/tx';

import type { K1NoteSignature, NoteData } from '@oxide/oxide-lib/types.js';

import { beforeAll, describe, expect, it, jest } from '@jest/globals';

import { PermanentError } from './errors.js';
import { describeAccountingEffects, withProvenTxGuard } from './proven_tx_guard.js';
import type { CollectedAccountingEffects, NullificationEffectData } from './token_operations_collector.js';

let alice: AztecAddress;
let carol: AztecAddress;

beforeAll(async () => {
  alice = await AztecAddress.random();
  carol = await AztecAddress.random();
});

const zeroSignature: K1NoteSignature = { sLo: Fr.ZERO, sHi: Fr.ZERO, rLo: Fr.ZERO, rHi: Fr.ZERO };

function note(amount: number, owner: AztecAddress, randomnessIndex: number): NoteData {
  return { amount: new Fr(amount), owner, randomness: new Fr(randomnessIndex) };
}

function spend(amount: number, owner: AztecAddress, randomnessIndex: number): NullificationEffectData {
  return {
    amount: new Fr(amount),
    owner,
    randomness: new Fr(randomnessIndex),
    storageSlot: new Fr(1),
    provenNoteHash: new Fr(1000 + amount),
    metadataStage: 0,
    metadataMaybeNoteNonce: Fr.ZERO,
    signature: zeroSignature,
    creationTxHash: TxHash.zero(),
  };
}

function effects(overrides: Partial<CollectedAccountingEffects> = {}): CollectedAccountingEffects {
  return {
    nullifiedNotes: [],
    createdNotes: [],
    withdrawals: [],
    deposits: [],
    squashedTransientNotes: [],
    ...overrides,
  };
}

/** The signed pass: spend Alice's 60 and 50 notes, leave her 40 change, pay Carol 70. */
function signedTransfer(): CollectedAccountingEffects {
  return effects({
    nullifiedNotes: [spend(60, alice, 1), spend(50, alice, 2)],
    createdNotes: [note(40, alice, 0), note(70, carol, 1)],
  });
}

/** The drifted pass: a 70-note arrived, so it alone covers the transfer and no change note is created. */
function driftedTransfer(): CollectedAccountingEffects {
  return effects({
    nullifiedNotes: [spend(70, alice, 3)],
    createdNotes: [note(70, carol, 0)],
  });
}

describe('describeAccountingEffects', () => {
  it('matches an identical re-execution', () => {
    expect(describeAccountingEffects(signedTransfer())).toEqual(describeAccountingEffects(signedTransfer()));
  });

  it('separates a drifted spend set from the signed one', () => {
    expect(describeAccountingEffects(driftedTransfer())).not.toEqual(describeAccountingEffects(signedTransfer()));
  });

  it('catches a created note that keeps its hash but shifts its signature slot', () => {
    const shifted = effects({
      nullifiedNotes: [spend(60, alice, 1), spend(50, alice, 2)],
      createdNotes: [note(70, carol, 1), note(40, alice, 0)],
    });
    expect(describeAccountingEffects(shifted)).not.toEqual(describeAccountingEffects(signedTransfer()));
  });

  it('catches drift that leaves the created notes untouched', () => {
    // The recipient note is identical, so only the nullifier set gives the drift away.
    const sameNotes = effects({
      nullifiedNotes: [spend(90, alice, 4)],
      createdNotes: [note(40, alice, 0), note(70, carol, 1)],
    });
    expect(describeAccountingEffects(sameNotes)).not.toEqual(describeAccountingEffects(signedTransfer()));
  });

  it('catches a changed withdrawal and a changed deposit', () => {
    const withdrawal = {
      l1Recipient: EthAddress.ZERO,
      amount: 5n,
      processorTip: 1n,
      proverTip: 1n,
      randomness: new Fr(7),
    };
    const deposit = {
      recipient: alice,
      amount: 5n,
      sharedSecretSalt: new Fr(3),
      inboxIndex: 2n,
      messageHash: new Fr(9),
    };
    expect(describeAccountingEffects(effects({ withdrawals: [withdrawal] }))).not.toEqual(
      describeAccountingEffects(effects({ withdrawals: [{ ...withdrawal, amount: 6n }] })),
    );
    expect(describeAccountingEffects(effects({ deposits: [deposit] }))).not.toEqual(
      describeAccountingEffects(effects({ deposits: [{ ...deposit, inboxIndex: 3n }] })),
    );
  });
});

/**
 * Stands in for `BaseWallet.sendTx`: prove through `this.pxe`, then broadcast. The guard must resolve
 * `this.pxe` to its wrapper and abort before `broadcasts` is incremented.
 */
class FakeWallet {
  broadcasts = 0;

  constructor(protected readonly pxe: { proveTx: (request: string) => Promise<TxProvingResult> }) {}

  async sendTx(request: string): Promise<void> {
    const provenTx = await this.pxe.proveTx(request);
    expect(provenTx).toBeDefined();
    this.broadcasts++;
  }
}

function fakeWallet(provenTx: TxProvingResult) {
  return new FakeWallet({ proveTx: jest.fn((_request: string) => Promise.resolve(provenTx)) });
}

describe('withProvenTxGuard', () => {
  const provenTx = { getOffchainEffects: () => [] } as unknown as TxProvingResult;

  it('broadcasts when the check passes', async () => {
    const wallet = fakeWallet(provenTx);
    const guarded = withProvenTxGuard(wallet as never, () => {});
    await (guarded as unknown as FakeWallet).sendTx('request');
    expect(wallet.broadcasts).toBe(1);
  });

  it('aborts the send without broadcasting when the check throws', async () => {
    const wallet = fakeWallet(provenTx);
    const guarded = withProvenTxGuard(wallet as never, () => {
      throw new Error('drifted');
    });
    await expect((guarded as unknown as FakeWallet).sendTx('request')).rejects.toThrow('drifted');
    expect(wallet.broadcasts).toBe(0);
  });

  it('hands the proved tx to the check', async () => {
    const wallet = fakeWallet(provenTx);
    const inspect = jest.fn();
    const guarded = withProvenTxGuard(wallet as never, inspect);
    await (guarded as unknown as FakeWallet).sendTx('request');
    expect(inspect).toHaveBeenCalledWith(provenTx);
  });

  it('refuses to wrap a wallet that exposes no pxe, rather than skip the check', () => {
    expect(() => withProvenTxGuard({} as never, () => {})).toThrow(PermanentError);
  });
});
