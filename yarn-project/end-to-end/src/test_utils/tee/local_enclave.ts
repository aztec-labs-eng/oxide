import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { RegisteredSignTokenOperationOutput, RegisteredTeeSigner } from '@oxide/oxide-client/types.js';
import type {
  EnclaveIdentity,
  EncryptionPublicKey,
  FrozenDepositsRefundFinalizationInput,
  FrozenDepositsRefundFinalizationOutput,
  FrozenNotesRefundFinalizationInput,
  FrozenNotesRefundFinalizationOutput,
  P384PublicKey,
  SecpPublicKey,
  TokenOperation,
  UnprocessedDepositRefundFinalizationInput,
  UnprocessedDepositRefundFinalizationOutput,
  WithdrawalFinalizationInput,
  WithdrawalFinalizationOutput,
} from '@oxide/oxide-lib/types.js';
import type { LocalTeeSigner } from '@oxide/tee-enclave/local_tee_signer.js';

/** An in-process enclave registered on a `TeeRegistry`: the test counterpart of `PinnedEnclave`. */
export class LocalEnclave implements RegisteredTeeSigner, EnclaveIdentity {
  constructor(
    readonly signer: LocalTeeSigner,
    readonly registrationLeafIndex: bigint,
  ) {}

  get l1SigningKey(): SecpPublicKey {
    return this.signer.l1SigningKey;
  }

  get noteSigningKey(): P384PublicKey {
    return this.signer.noteSigningKey;
  }

  get ethAddress(): EthAddress {
    return this.signer.ethAddress;
  }

  get encryptionPublicKey(): EncryptionPublicKey {
    return this.signer.encryptionPublicKey;
  }

  get teeRegistry(): EthAddress {
    return this.signer.teeRegistry;
  }

  async signTokenOperation(operation: TokenOperation): Promise<RegisteredSignTokenOperationOutput> {
    const output = await this.signer.signTokenOperation(operation);
    return { ...output, noteSigningKey: this.noteSigningKey, registrationLeafIndex: this.registrationLeafIndex };
  }

  signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput> {
    return this.signer.signWithdrawalFinalization(input);
  }

  signFrozenNotesRefundFinalization(
    input: FrozenNotesRefundFinalizationInput,
  ): Promise<FrozenNotesRefundFinalizationOutput> {
    return this.signer.signFrozenNotesRefundFinalization(input);
  }

  signFrozenDepositsRefundFinalization(
    input: FrozenDepositsRefundFinalizationInput,
  ): Promise<FrozenDepositsRefundFinalizationOutput> {
    return this.signer.signFrozenDepositsRefundFinalization(input);
  }

  signUnprocessedDepositRefundFinalization(
    input: UnprocessedDepositRefundFinalizationInput,
  ): Promise<UnprocessedDepositRefundFinalizationOutput> {
    return this.signer.signUnprocessedDepositRefundFinalization(input);
  }
}
