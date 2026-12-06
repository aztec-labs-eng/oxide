# Connect to an enclave

Every Oxide operation needs a signature from a registered enclave. `RemoteTeeSigner` is the client for one.

```ts
import { createExtendedL1Client } from '@aztec/ethereum/client';
import { OxidePortalContract } from '@oxide/l1-contracts';
import { RemoteTeeSigner } from '@oxide/oxide-client/remote_signer.js';

const l1Client = createExtendedL1Client([L1_RPC_URL], L1_PRIVATE_KEY, chain);
const portal = new OxidePortalContract(l1Client, PORTAL_ADDRESS);

const signer = await RemoteTeeSigner.connect(ENCLAVE_URL, portal, { timeoutMs: 60_000 });
```

`connect` won't return a signer it can't trust. It:

1. Fetches the enclave's attestation, the only plaintext call.
2. Derives the enclave's L1 address from its signing key.
3. Checks that the portal has a binding for that address and that the binding's PCR0 is approved.
4. Checks that the attested signing key and encryption key match the keys registered on L1.

It throws on any mismatch. After that, every request is sealed with HPKE (RFC 9180: DHKEM(P-256, HKDF-SHA256), AES-128-GCM) to the enclave's registered encryption key. The operator's proxy only sees ciphertext.

## Choosing an enclave

Any registered enclave can sign for any user. Enclaves are stateless, so you can use a different one for each operation and fail over freely. A deployment's default enclave URL is in its env registry entry.

## Custom signers

`submit` and the L1 helpers accept any `TeeSigner`:

```ts
interface TeeSigner {
  readonly publicKey: SecpPublicKey;
  readonly ethAddress: EthAddress;
  readonly encryptionPublicKey: P256PublicKey;
  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput>;
  signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput>;
  signFrozenNotesRefundFinalization(input: FrozenNotesRefundFinalizationInput): Promise<FrozenNotesRefundFinalizationOutput>;
  signFrozenDepositRefundFinalization(input: FrozenDepositRefundFinalizationInput): Promise<FrozenDepositRefundFinalizationOutput>;
  signUnprocessedDepositRefundFinalization(input: UnprocessedDepositRefundFinalizationInput): Promise<UnprocessedDepositRefundFinalizationOutput>;
}
```

For example, wrap `RemoteTeeSigner` to retry across several enclaves.
