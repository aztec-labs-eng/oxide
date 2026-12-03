import type { Buffer32 } from '@aztec-labs/foundation/buffer';
import type { EthAddress } from '@aztec-labs/foundation/eth-address';

import type { BlsPublicKey } from '@oxide/oxide-lib-tee/bls.js';

import type { BlsSigner } from './bls_signer.js';
import type { SignatureBudget } from './signature_budget.js';

/** Signer that consumes one budget unit per signature. */
export class SignerWithBudget {
  constructor(
    private readonly signer: BlsSigner,
    private readonly budget: SignatureBudget,
  ) {}

  get address(): EthAddress {
    return this.signer.address;
  }

  get publicKey(): BlsPublicKey {
    return this.signer.publicKey;
  }

  sign(message: Buffer32): Buffer {
    this.budget.consume();
    return this.signer.sign(message);
  }
}
