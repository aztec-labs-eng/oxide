import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';
import type { Wallet } from '@aztec/aztec.js/wallet';

import { SIPABroadcasterContract } from '@oxide/noir-contracts.js/SIPABroadcaster';
import type { SipaIntentBroadcaster } from '@oxide/oxide-lib/intent_payload.js';
import type { L1OperationBroadcaster, SipaBroadcaster } from '@oxide/oxide-lib/l1_operation_calldata.js';

import type { SipaNoteReader } from './broadcaster_calls.js';

export {
  broadcastL1Operation,
  broadcastSipa,
  fetchSipaNotes,
  type SipaNote,
  type SipaNoteArgs,
  type SipaNoteReader,
} from './broadcaster_calls.js';

// Compile-time: the generated bindings satisfy the structural types the artifact-free
// `broadcaster_calls.ts` is written against, so contract or codegen drift surfaces here as a type error
// instead of in clients without the artifact.
type Satisfies<T extends U, U> = T;
type _BindingsSatisfyStructuralTypes = Satisfies<
  SIPABroadcasterContract,
  L1OperationBroadcaster & SipaBroadcaster & SipaIntentBroadcaster & SipaNoteReader
>;

/**
 * Register the SIPABroadcaster with the wallet's PXE and return a handle to it.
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
