# Constants

Protocol constants are generated from one Noir source and shared by the contracts, circuits, enclave and SDK.

## Limits

| Constant | Value | |
| --- | --- | --- |
| `TX_AMOUNT_CAP` | `2500 × 10¹⁸` base units | Maximum per deposit, created note, withdrawal and refund |
| Amount width | `u128` | Largest representable amount |
| `MAX_FROZEN_NOTES_PER_REFUND` | `10` | Notes per frozen-notes refund proof |
| `TEE_ATTESTATION_MAX_AGE` | 1 hour | Maximum attestation age at `registerTee` |

## Signature domains

Every enclave signature digest includes a domain tag, so a signature for one flow can't be replayed in another.

| Domain | Value | Signed when |
| --- | --- | --- |
| `NOTE` | `0` | A note is created |
| `WITHDRAWAL` | `1` | A withdrawal is burned on L2 |
| `WITHDRAWAL_FINALIZED` | `2` | A withdrawal is finalised on L1, or refunded after a freeze |
| `FROZEN_NOTES_REFUND` | `3` | Frozen notes are refunded |
| `FROZEN_DEPOSIT_REFUND` | `4` | A frozen deposit is refunded |
| `UNPROCESSED_DEPOSIT_REFUND` | `5` | An unprocessed deposit is refunded |

L2 signatures are ECDSA over secp256k1 with a Poseidon2 digest, so they're cheap to verify in Noir. L1 signatures are ECDSA over secp256k1 with a SHA-256 digest, recovered with `ecrecover`.

## Hashes

```text
recipientHash  = sha256ToField("OXIDE_BRIDGE_V1\0" || messageSecret || recipient)
claim content  = sha256ToField(selector("claim(bytes32,uint256)") || recipientHash || amount)
withdraw content = sha256ToField(selector("tippedWithdraw(address,uint256,uint256,uint256,uint256)")
                   || l1Recipient || amount || processorTip || proverTip || randomness)
```

## Enclave channel

| | |
| --- | --- |
| Encryption | HPKE (RFC 9180) mode_base, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-128-GCM |
| Framing | 4-byte big-endian length prefix + JSON, 16 MiB maximum |
| Transport | `POST /rpc` on the operator's proxy |
| Plaintext methods | `getAttestation` only |

Source of truth: [`noir-projects/oxide_lib/src/constants.nr`](https://github.com/aztec-labs-eng/oxide/blob/main/noir-projects/oxide_lib/src/constants.nr).
