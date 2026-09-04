/**
 * The transfer-key nonce capsule, which carries the escrow that lets a sender reopen the `Transfer` log it sealed for
 * its recipient.
 *
 * The slot is the part that can break silently: the contract reads the nonce from a slot it derives itself, so a
 * client that writes any other slot publishes nothing at all, and every transfer still succeeds. Nothing else in the
 * flow would notice, and the memo would simply turn out to be unrecoverable later. So the slot is pinned here to the
 * same literal the contract's own suite pins (`transfer_key_nonce_capsule_slot_is_pinned` in
 * noir-projects/oxide_token_contract/src/test.nr): one of the two suites fails the moment the derivations disagree.
 *
 * The other half of the escrow, the siloing the protocol applies to a private log's first field before publishing it,
 * is pinned on the Noir side alone (`siloed_private_log_first_field_is_pinned`). It is a Poseidon hash, and the
 * barretenberg WASM that computes it cannot run under this package's jest setup.
 */
import { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';

import { describe, expect, it } from '@jest/globals';

import { buildTransferKeyNonceCapsule } from './capsules.js';

const TOKEN = AztecAddress.fromBigIntUnsafe(0x114ecan);
const NONCE = new Fr(0x0123456789abcdefn);

describe('buildTransferKeyNonceCapsule', () => {
  it('addresses the slot the contract loads the nonce from', () => {
    // OxideToken::OXIDE_TOKEN_TRANSFER_KEY_NONCE_SLOT.
    expect(buildTransferKeyNonceCapsule(TOKEN, NONCE).storageSlot.toString()).toBe(
      '0x00fdde26fd9032499f7289e3ce9dba9fbe070290730139a141db2b8fef52bec4',
    );
  });

  it('scopes the capsule to the token being transferred', () => {
    // Capsules are per-contract, so a capsule addressed elsewhere is invisible to the token reading it.
    expect(buildTransferKeyNonceCapsule(TOKEN, NONCE).contractAddress).toEqual(TOKEN);
  });

  it('carries the nonce as the only field', () => {
    // The contract loads a single Field from the slot; a longer capsule would deserialize to a different nonce, and
    // the sender would derive its key stream from a value the chain never saw.
    expect(buildTransferKeyNonceCapsule(TOKEN, NONCE).data).toEqual([NONCE]);
  });

  it('passes the nonce through unchanged, so each transfer escrows its own', () => {
    // The nonce must be random per transfer: a constant would mark every transfer of this token on chain. The builder
    // does not generate it, so this pins that it does not rewrite it either.
    const other = new Fr(0xfeedn);
    expect(buildTransferKeyNonceCapsule(TOKEN, other).data).toEqual([other]);
    expect(buildTransferKeyNonceCapsule(TOKEN, other).data).not.toEqual([NONCE]);
  });

  it('refuses a zero nonce instead of escrowing nothing quietly', () => {
    // The contract reads zero as "no escrow" (see transfer_with_a_zero_nonce_publishes_no_escrow_log in the Noir
    // suite). A capsule built around it would look attached and publish nothing, and the loss would only surface as
    // an unrecoverable memo long afterwards.
    expect(() => buildTransferKeyNonceCapsule(TOKEN, Fr.ZERO)).toThrow(/non-zero/);
  });
});
