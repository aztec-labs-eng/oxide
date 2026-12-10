# Constants

The protocol constants come from one Noir source, `noir-projects/oxide_lib/src/constants.nr`. A generator copies them into the Solidity contracts and the TypeScript packages.

## Limits

| Constant | Value | |
| --- | --- | --- |
| `TX_AMOUNT_CAP` | Set for each portal | Maximum for each deposit, withdrawal and refund. See [Supported assets](/supported-assets). |
| `max_note_amount` | Equal to `TX_AMOUNT_CAP` | Maximum for each L2 note and transfer |
| Amount width | `u128` | Largest amount |
| `MAX_FROZEN_NOTES_PER_REFUND` | `20` | Notes in one frozen-notes refund proof |
| `MAX_FROZEN_DEPOSITS_PER_REFUND` | `5` | Deposits in one frozen-deposits refund proof |
| `TEE_ATTESTATION_MAX_AGE` | 1 hour | Maximum age of an attestation at `registerTee` |
| Signature limit | 1,000,000, less a random amount of up to 10% | Signatures of one enclave instance |
| `TOKEN_UPDATE_DELAY` | 315,360,000 s (10 years) | The L2 token's class-update delay after `lock_update_delay` |
| `MAX_PRIORITY_FEE_WEI` | 0.1 gwei | The highest priority fee that relayers pay and subsidies cover |

## Signature domains

Each message that an enclave signs starts with a domain byte, so a signature for one flow cannot be used in another.

| Domain | Value | Signed when |
| --- | --- | --- |
| `TX` | `0` | A token operation is signed: one signature for the tx, which covers its notes and its withdrawals |
| `WITHDRAWAL_FINALIZED` | `2` | A withdrawal is finalized on L1 |
| `FROZEN_NOTES_REFUND` | `3` | Frozen notes are refunded |
| `FROZEN_DEPOSITS_REFUND` | `4` | Frozen deposits are refunded |
| `UNPROCESSED_DEPOSIT_REFUND` | `5` | An unprocessed deposit is refunded |

All enclave signatures are LMS signatures (RFC 8554, `LMS_SHA256_M24_H20` with `LMOTS_SHA256_N24_W4` from RFC 9858) over the message itself. The L2 tx message is the fields of the signed data, each as 32 big-endian bytes; the leading zero bytes of the domain field come before the domain byte. The portal computes the signer's key from an L1 signature and checks that its `TeeRegistry` registered the hash of that key.

## Hashes

```text
recipientCommitment   = poseidon2([sharedSecretSalt, recipient], SECRET_HASH separator)
deposit content       = sha256ToField(selector("deposit(uint256)") || amount)
withdraw content      = sha256ToField(selector("withdraw(address,bytes32,uint256,uint256,uint256)")
                          || executor || userPayloadHash || amount || proverTip || randomness)
userPayloadHash       = sha256ToField(userPayload)
withdrawal message    = WITHDRAWAL_FINALIZED || teeRegistry || archiveRoot || withdrawalId || messageHash
TEE id                = keccak256(LMS public key)
refundCommitment      = H(executor, userPayloadHash)
```

`sha256ToField` is SHA-256 truncated into the BN254 field, as Aztec computes it.

## Enclave channel

| | |
| --- | --- |
| Encryption | HPKE (RFC 9180) mode_base, MLKEM1024-P384 (draft-ietf-hpke-pq), HKDF-SHA384, AES-256-GCM |
| Framing | 4-byte big-endian length, then JSON. 9 MiB maximum. |
| Transport | `POST /rpc` on the router or the host proxy |
| Plaintext methods | `getAttestation` only |

Source: [`noir-projects/oxide_lib/src/constants.nr`](https://github.com/aztec-labs-eng/oxide/blob/main/noir-projects/oxide_lib/src/constants.nr).
