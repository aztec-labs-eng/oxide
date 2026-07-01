import type { AztecAddress } from '@aztec/aztec.js/addresses';
import { Fr } from '@aztec/aztec.js/fields';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';

/** Matches aztec.nr `view_notes`' per-call cap */
const MAX_NOTES_PER_PAGE = 10;

/**
 * Register the SIPABroadcaster with the wallet's PXE and return a handle to it.
 *
 * `SIPABroadcasterContract.at` only builds a client-side handle; the PXE additionally needs the on-chain
 * contract instance (fetched from the node) registered before it can resolve calls to that address.
 */
export async function registerSipaBroadcaster(
  node: AztecNode,
  wallet: Wallet,
  broadcaster: AztecAddress,
): Promise<SIPABroadcasterContract> {
  const instance = await node.getContract(broadcaster);
  if (!instance) {
    throw new Error(`SIPABroadcaster instance not found at ${broadcaster.toString()}`);
  }
  await wallet.registerContract(instance, SIPABroadcasterContract.artifact);
  return SIPABroadcasterContract.at(broadcaster, wallet);
}

/**
 * Page `recipient`'s SIPA notes off the broadcaster, returning each note's `message_secret` (all a
 * `SIPANote` carries). `view_notes` caps a page at `MAX_NOTES_PER_PAGE`, so we re-request with a bumped
 * offset until a short page comes back.
 */
export async function fetchSipaNoteSecrets(
  broadcaster: SIPABroadcasterContract,
  recipient: AztecAddress,
): Promise<Fr[]> {
  const secrets: Fr[] = [];
  for (let offset = 0; ; offset += MAX_NOTES_PER_PAGE) {
    const { result } = await broadcaster.methods.get_sipa_notes(recipient, offset).simulate({ from: recipient });
    const len = Number(result.len);
    for (let i = 0; i < len; i++) {
      const secret = result.storage[i].message_secret;
      secrets.push(secret instanceof Fr ? secret : new Fr(BigInt(secret)));
    }
    if (len < MAX_NOTES_PER_PAGE) {
      break;
    }
  }
  return secrets;
}
