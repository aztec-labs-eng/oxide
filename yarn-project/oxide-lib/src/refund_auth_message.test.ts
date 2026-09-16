import { Fr } from '@aztec/aztec.js/fields';
import { poseidon2HashWithSeparator } from '@aztec/foundation/crypto/poseidon';
import { EthAddress } from '@aztec/foundation/eth-address';

import { describe, expect, it } from '@jest/globals';

import { DOM_SEP__FROZEN_NOTES_AUTH, MAX_FROZEN_NOTES_PER_REFUND } from './oxide_constants.gen.js';
import { computeFrozenNotesRefundAuthMessage } from './refund_auth_message.js';

describe('computeFrozenNotesRefundAuthMessage', () => {
  const l1Recipient = EthAddress.fromField(new Fr(0xabcd));
  const processorTip = 7n;
  const hashes = [new Fr(11), new Fr(22), new Fr(33)];

  it('hashes [l1_recipient, processor_tip, h_0..h_9] with zero padding, as the frozen_notes_refund circuit does', async () => {
    const expected = await poseidon2HashWithSeparator(
      [
        l1Recipient.toField(),
        new Fr(processorTip),
        ...hashes,
        ...Array(MAX_FROZEN_NOTES_PER_REFUND - hashes.length).fill(Fr.ZERO),
      ],
      DOM_SEP__FROZEN_NOTES_AUTH,
    );
    expect(await computeFrozenNotesRefundAuthMessage(hashes, l1Recipient, processorTip)).toEqual(expected);
  });

  it('accepts a full set of notes without padding', async () => {
    const full = Array.from({ length: MAX_FROZEN_NOTES_PER_REFUND }, (_, i) => new Fr(i + 1));
    const expected = await poseidon2HashWithSeparator(
      [l1Recipient.toField(), new Fr(processorTip), ...full],
      DOM_SEP__FROZEN_NOTES_AUTH,
    );
    expect(await computeFrozenNotesRefundAuthMessage(full, l1Recipient, processorTip)).toEqual(expected);
  });

  it('depends on the note order', async () => {
    const inOrder = await computeFrozenNotesRefundAuthMessage(hashes, l1Recipient, processorTip);
    const swapped = await computeFrozenNotesRefundAuthMessage(
      [hashes[1]!, hashes[0]!, hashes[2]!],
      l1Recipient,
      processorTip,
    );
    expect(swapped).not.toEqual(inOrder);
  });

  it('binds the destination and the tip', async () => {
    const base = await computeFrozenNotesRefundAuthMessage(hashes, l1Recipient, processorTip);
    const otherRecipient = await computeFrozenNotesRefundAuthMessage(
      hashes,
      EthAddress.fromField(new Fr(0xdcba)),
      processorTip,
    );
    const otherTip = await computeFrozenNotesRefundAuthMessage(hashes, l1Recipient, processorTip + 1n);
    expect(otherRecipient).not.toEqual(base);
    expect(otherTip).not.toEqual(base);
  });

  it('rejects more notes than the circuit accepts', async () => {
    const over = Array.from({ length: MAX_FROZEN_NOTES_PER_REFUND + 1 }, (_, i) => new Fr(i + 1));
    await expect(computeFrozenNotesRefundAuthMessage(over, l1Recipient, processorTip)).rejects.toThrow(/max 10/);
  });
});
