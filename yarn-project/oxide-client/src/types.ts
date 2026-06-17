import type { AztecAddress } from '@aztec/aztec.js/addresses';
import type { AztecNode } from '@aztec/aztec.js/node';

import type { TEEPortalContract } from '@oxide/l1-contracts';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

/**
 * Per-submission context shared by the L1 finalize helpers.
 */
export interface L1SubmitContext {
  portal: TEEPortalContract;
  node: AztecNode;
  signer: TeeSigner;
  /** Address of the L2 token contract. */
  // TODO: just rename this to l2Token
  contract: AztecAddress;
}
