import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type {
  EnclaveIdentity,
  FrozenDepositRefundFinalizationInput,
  FrozenDepositRefundFinalizationOutput,
  FrozenNotesRefundFinalizationInput,
  FrozenNotesRefundFinalizationOutput,
  P256PublicKey,
  SecpPublicKey,
  TeeSigner,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
  UnprocessedDepositRefundFinalizationOutput,
  WithdrawalFinalizationInput,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';

import type { RegisteredSignTokenOperationOutput, RegisteredTeeSigner } from './types.js';

/** An in-process signer that knows its `TeeRegistry`, for example `LocalTeeSigner` from `@oxide/tee-enclave`. */
export type LocalSigner = TeeSigner & EnclaveIdentity & { readonly teeRegistry: EthAddress };

/**
 * An in-process enclave registered on a `TeeRegistry`: the test counterpart of `PinnedEnclave`. Test harnesses outside
 * this repository use it to sign with a local key.
 */
export class LocalEnclave<S extends LocalSigner = LocalSigner> implements RegisteredTeeSigner, EnclaveIdentity {
  constructor(
    readonly signer: S,
    readonly registrationLeafIndex: bigint,
  ) {}

  get publicKey(): SecpPublicKey {
    return this.signer.publicKey;
  }

  get ethAddress(): EthAddress {
    return this.signer.ethAddress;
  }

  get encryptionPublicKey(): P256PublicKey {
    return this.signer.encryptionPublicKey;
  }

  get teeRegistry(): EthAddress {
    return this.signer.teeRegistry;
  }

  async signTokenOperation(operation: TokenOperation): Promise<RegisteredSignTokenOperationOutput> {
    const output = await this.signer.signTokenOperation(operation);
    return { ...output, publicKey: this.publicKey, registrationLeafIndex: this.registrationLeafIndex };
  }

  signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput> {
    return this.signer.signWithdrawalFinalization(input);
  }

  signFrozenNotesRefundFinalization(
    input: FrozenNotesRefundFinalizationInput,
  ): Promise<FrozenNotesRefundFinalizationOutput> {
    return this.signer.signFrozenNotesRefundFinalization(input);
  }

  signFrozenDepositRefundFinalization(
    input: FrozenDepositRefundFinalizationInput,
  ): Promise<FrozenDepositRefundFinalizationOutput> {
    return this.signer.signFrozenDepositRefundFinalization(input);
  }

  signUnprocessedDepositRefundFinalization(
    input: UnprocessedDepositRefundFinalizationInput,
  ): Promise<UnprocessedDepositRefundFinalizationOutput> {
    return this.signer.signUnprocessedDepositRefundFinalization(input);
  }
}
