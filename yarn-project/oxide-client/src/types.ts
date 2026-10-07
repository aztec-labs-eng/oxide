import type { AztecAddress } from '@aztec-labs/aztec.js/addresses';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { OxidePortalContract } from '@oxide/l1-contracts';
import type { TeeSigner } from '@oxide/oxide-lib/types.js';

import type { ChainDataSource } from './chain_data_source.js';

/**
 * Per-submission context shared by the L1 finalize helpers.
 */
export interface L1SubmitContext {
  portal: OxidePortalContract;
  chain: ChainDataSource;
  signer: RegisteredTeeSigner;
  l2Token: AztecAddress;
}

/** A client-side handle to an enclave registered on a `TeeRegistry`. */
export interface RegisteredTeeSigner extends TeeSigner {
  readonly teeRegistry: EthAddress;
  /** Leaf index of this signer's `teeRegistry` registration, published in the `TEEMetadata` of its notes. */
  readonly registrationLeafIndex: bigint;
}
