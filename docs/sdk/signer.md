# Connect to an enclave

Each Oxide operation needs a signature from a registered enclave. `FleetSigner` is the client for a fleet of enclaves behind one URL.

```ts
import { OxidePortalContract } from '@oxide/l1-contracts';
import { FleetSigner } from '@oxide/oxide-client/fleet_signer.js';

const portal = new OxidePortalContract(l1Client, PORTAL_ADDRESS);
const signer = await FleetSigner.connect(ENCLAVE_URL, portal);
```

`connect` returns only a signer that it has checked against L1:

1. It fetches an attestation from the fleet. This is the only plaintext call.
2. It computes the enclave's TEE id, the hash of the attested signing key.
3. It reads the portal's `TeeRegistry` and the registration of that TEE id.
4. It checks that the attested signing key is the registered key, and that the attested encryption key has the registered hash.

It throws on a mismatch. The check is sufficient because the `TeeRegistry` registers only enclaves that run its PCR0. The signer then pins that enclave and seals every request to its registered encryption key with HPKE (RFC 9180: MLKEM1024-P384, HKDF-SHA384, AES-256-GCM). Each request is one sealed message, and each response is one sealed message. The host proxy and the router see only ciphertext.

## Fleets and failover

The URL in the bridges manifest points to a router in front of several enclave hosts. A request without an enclave header goes to the next ready enclave. A sealed request names its enclave, because only that enclave can open it.

Every registered enclave is an equal peer. If the router says that the pinned enclave is gone, `FleetSigner` pins another one and tries again. If the router has no enclave to route to, it fails at once, so the caller can retry later.

| Option | Default | |
| --- | --- | --- |
| `timeouts.attestationMs` | `30000` | Timeout of the attestation fetch |
| `timeouts.operationMs` | `180000` | Timeout of one sealed call |
| `maxAttempts` | `3` | Attempts for one operation |
| `fetch` | global `fetch` | Use your own `fetch`, for example to send through a proxy |

Each `signTokenOperation` result includes the public key and the registration leaf index of the enclave that signed. These can change between calls, because the signer can move to another enclave.

## Custom signers

`submit` and the L1 helpers accept any `RegisteredTeeSigner`: a `TeeSigner` with a `teeRegistry` address.

```ts
interface TeeSigner {
  signTokenOperation(operation: TokenOperation): Promise<SignTokenOperationOutput>;
  signWithdrawalFinalization(input: WithdrawalFinalizationInput): Promise<WithdrawalFinalizationOutput>;
  signFrozenNotesRefundFinalization(input: FrozenNotesRefundFinalizationInput): Promise<FrozenNotesRefundFinalizationOutput>;
  signFrozenDepositsRefundFinalization(input: FrozenDepositsRefundFinalizationInput): Promise<FrozenDepositsRefundFinalizationOutput>;
  signUnprocessedDepositRefundFinalization(input: UnprocessedDepositRefundFinalizationInput): Promise<UnprocessedDepositRefundFinalizationOutput>;
}
```
