import { CallAuthorizationRequest } from '@aztec/aztec.js/authorization';
import { Fr } from '@aztec/foundation/curves/bn254';
import { EthAddress } from '@aztec/foundation/eth-address';
import { AztecAddress } from '@aztec/stdlib/aztec-address';
import { OFFCHAIN_MESSAGE_IDENTIFIER, type OffchainEffect, TxHash } from '@aztec/stdlib/tx';

import {
  DEPOSIT_EFFECT_TYPE,
  INSERTION_EFFECT_TYPE,
  NULLIFICATION_EFFECT_TYPE,
  WITHDRAWAL_EFFECT_TYPE,
} from '@oxide/oxide-lib/oxide_constants.gen.js';

import { beforeAll, describe, expect, it } from '@jest/globals';

import { PermanentError } from './errors.js';
import { NoteStage, collectTokenEffects } from './token_operations_collector.js';

let token: AztecAddress;
let owner: AztecAddress;

beforeAll(async () => {
  token = await AztecAddress.random();
  owner = await AztecAddress.random();
});

function effect(contractAddress: AztecAddress, data: Fr[]): OffchainEffect {
  return { contractAddress, data };
}

// A settled-note nullification (non-zero creation tx hash), so squashing leaves it alone.
function nullificationData(): Fr[] {
  return [
    new Fr(NULLIFICATION_EFFECT_TYPE),
    new Fr(100n),
    owner.toField(),
    Fr.random(),
    Fr.random(),
    Fr.random(),
    new Fr(NoteStage.SETTLED),
    Fr.ZERO,
    Fr.random(),
    Fr.random(),
    Fr.random(),
    Fr.random(),
    new Fr(42n),
  ];
}

function insertionData(): Fr[] {
  return [new Fr(INSERTION_EFFECT_TYPE), new Fr(200n), owner.toField(), Fr.random(), Fr.random()];
}

function withdrawalData(): Fr[] {
  return [
    new Fr(WITHDRAWAL_EFFECT_TYPE),
    EthAddress.random().toField(),
    new Fr(300n),
    new Fr(1n),
    new Fr(2n),
    Fr.random(),
  ];
}

function depositData(): Fr[] {
  return [new Fr(DEPOSIT_EFFECT_TYPE), owner.toField(), new Fr(400n), Fr.random(), new Fr(7n), Fr.random()];
}

describe('collectTokenEffects', () => {
  it('collects all four accounting effect shapes', async () => {
    const collected = await collectTokenEffects(token, [
      effect(token, nullificationData()),
      effect(token, insertionData()),
      effect(token, withdrawalData()),
      effect(token, depositData()),
    ]);

    expect(collected.nullifiedNotes).toHaveLength(1);
    expect(collected.nullifiedNotes[0].owner.equals(owner)).toBe(true);
    expect(collected.nullifiedNotes[0].creationTxHash.equals(TxHash.fromField(new Fr(42n)))).toBe(true);
    expect(collected.createdNotes).toHaveLength(1);
    expect(collected.createdNotes[0].amount.toBigInt()).toBe(200n);
    expect(collected.withdrawals).toHaveLength(1);
    expect(collected.withdrawals[0].amount).toBe(300n);
    expect(collected.deposits).toHaveLength(1);
    expect(collected.deposits[0].amount).toBe(400n);
    expect(collected.squashedTransientNotes).toHaveLength(0);
  });

  it('skips effects that match no accounting shape and still collects the accounting ones', async () => {
    // A private event the token delivered offchain: an unknown discriminator, arbitrary length.
    const foreignEvent = [new Fr(0xdeadbeefn), Fr.random(), Fr.random(), Fr.random()];
    // An accounting `typ` with the wrong length must be skipped too — even when the length matches a
    // different accounting shape (insertion's `typ` with withdrawal's length here).
    const truncatedNullification = nullificationData().slice(0, 6);
    const mislenInsertion = [new Fr(INSERTION_EFFECT_TYPE), ...withdrawalData().slice(1)];

    const collected = await collectTokenEffects(token, [
      effect(token, foreignEvent),
      effect(token, truncatedNullification),
      effect(token, mislenInsertion),
      effect(token, insertionData()),
      effect(token, []),
    ]);

    expect(collected.nullifiedNotes).toHaveLength(0);
    expect(collected.createdNotes).toHaveLength(1);
    expect(collected.createdNotes[0].amount.toBigInt()).toBe(200n);
    expect(collected.withdrawals).toHaveLength(0);
    expect(collected.deposits).toHaveLength(0);
  });

  it('skips offchain messages, call authwit requests, and other contracts', async () => {
    const other = await AztecAddress.random();
    const authwitSelector = (await CallAuthorizationRequest.getSelector()).toField();

    const collected = await collectTokenEffects(token, [
      effect(token, [OFFCHAIN_MESSAGE_IDENTIFIER, ...insertionData()]),
      effect(token, [authwitSelector, Fr.random()]),
      effect(other, insertionData()),
      effect(token, insertionData()),
    ]);

    expect(collected.createdNotes).toHaveLength(1);
    expect(collected.nullifiedNotes).toHaveLength(0);
  });

  it('throws when no accounting effects remain', async () => {
    const foreignEvent = [new Fr(0xdeadbeefn), Fr.random()];
    await expect(collectTokenEffects(token, [effect(token, foreignEvent)])).rejects.toThrow(PermanentError);
  });
});
