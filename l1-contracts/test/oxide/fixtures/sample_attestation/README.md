# Sample Nitro attestation — oxide-tee enclave

This bundle is a single live attestation pulled from the running enclave at
`http://23.20.223.75:8080/rpc` on 2026-05-06. It contains the raw COSE_Sign1
document plus the cabundle and signing certificate broken out as PEM/DER for
convenience.

## Files

| File                            | What it is                                                                |
|---------------------------------|---------------------------------------------------------------------------|
| `attestation.cose`              | Raw bytes of the AWS-Nitro COSE_Sign1 document — what NSM emits           |
| `attestation.b64`               | Same bytes, base64 (this is what the RPC returns in `result.attestation`) |
| `rpc_result.json`               | Full `getAttestation` JSON response (attestation + pubkeys + eth address) |
| `payload.json`                  | The decoded inner payload of the COSE_Sign1 (PCRs, user_data, etc.)       |
| `cose_protected_header.json`    | Decoded protected header (algorithm = ES384)                              |
| `certificate.{der,pem}`         | Leaf signing cert — what signs the COSE_Sign1                             |
| `cabundle/NN.{der,pem}`         | Cert chain in array order from the payload (root → instance CA)           |
| `cabundle.pem`                  | Same cabundle, concatenated PEM, for `openssl verify -untrusted`          |
| `extract.mjs`                   | The script used to produce all the above                                  |

## How to fetch a fresh one yourself

The proxy is plain HTTP. Wire format on `POST /rpc` is `[4-byte BE length][JSON]`,
where the JSON for this call is just `{"method":"getAttestation"}`. The response
is the same length-prefixed framing wrapping a JSON envelope.

The fastest way is just to run `node extract.mjs` in this directory (point it at
the right URL via `ENCLAVE_URL=...`). With curl + xxd it's also a one-liner; ask
if you'd like one.

## Cert chain sanity check

```
openssl verify -CAfile cabundle/00.pem -untrusted cabundle.pem certificate.pem
# → certificate.pem: OK
```

`cabundle/00.pem` is the AWS Nitro root (`CN=aws.nitro-enclaves`). It's
self-signed and matches the published root at
<https://aws-nitro-enclaves.amazonaws.com/AWS_NitroEnclaves_Root-G1.zip> — pin
that root, don't trust the one shipped in the document.

## What's in `user_data` (the custom commitment)

The `user_data` field of the attestation document is a **32-byte SHA-256** over
a deterministic preimage that binds the enclave's keys to the bridge it serves.
Both the enclave (when calling NSM) and the verifier (when checking the
attestation) recompute the exact same preimage and compare.

### Preimage layout used by the captured enclave (244 bytes total, no separators)

> The schema below is what the enclave at capture time used. The current
> `TEERegistrationLib._userDataDigest` produces a different preimage (no bridge-context
> fields, P-256 encryption pubkey split into X/Y) — see `yarn-project/tee-attestation/src/user_data.ts`
> for the live shape. This sample is retained for the
> `TEEPortal.registerTee.realNitro.t.sol` regression test, which deliberately exercises the
> user_data-mismatch revert path against a real captured Nitro document.


| Field                   | Size      | Notes                                              |
|-------------------------|-----------|----------------------------------------------------|
| Domain prefix           | 12 bytes  | ASCII `"oxide-tee/v1"`                             |
| Signing pubkey X        | 32 bytes  | secp256k1, big-endian                              |
| Signing pubkey Y        | 32 bytes  | secp256k1, big-endian                              |
| Ethereum address        | 20 bytes  | derived from the signing pubkey                    |
| X25519 encryption pubkey| 32 bytes  | raw Curve25519 (RFC 7748)                          |
| L1 portal address       | 20 bytes  | EthAddress of the L1 portal contract               |
| L1 chain ID             | 32 bytes  | big-endian unsigned                                |
| L2 bridge address       | 32 bytes  | Aztec contract address                             |
| Rollup version          | 32 bytes  | big-endian unsigned                                |

Then `user_data = SHA-256(preimage)`.

The Ethereum address is committed redundantly even though it's derivable from
the signing pubkey — this is on purpose so a verifier can pin the address
without doing keccak.

### Reference implementation

```ts
// yarn-project/tee-attestation/src/user_data.ts
export const ATTESTATION_USER_DATA_DOMAIN = Buffer.from('oxide-tee/v1');

export function buildAttestationUserData(
  publicKey,        // secp256k1 point with .x and .y as 32-byte big-endian buffers
  ethAddress,       // 20-byte buffer
  encryptionPublicKey, // 32-byte X25519 buffer
  bridgeContext,    // { l1Portal, l1ChainId, l2Bridge, rollupVersion }
) {
  return sha256(Buffer.concat([
    ATTESTATION_USER_DATA_DOMAIN,
    publicKey.x.toBuffer(),
    publicKey.y.toBuffer(),
    ethAddress.toBuffer(),
    encryptionPublicKey,
    bridgeContext.l1Portal.toBuffer(),
    toBufferBE(bridgeContext.l1ChainId, 32),
    bridgeContext.l2Bridge.toBuffer(),
    toBufferBE(bridgeContext.rollupVersion, 32),
  ]));
}
```

The `nonce` and `public_key` fields in the COSE payload are not used (the
"public key" the enclave cares about lives inside `user_data` so it's bound to
the bridge context too). `nonce` is `null` in this build but a verifier should
treat it as caller-supplied if you ever start providing one — keep it
unconstrained or whitelisted.

## What to verify (the standard Nitro recipe)

1. CBOR-decode `attestation.cose` as a 4-tuple COSE_Sign1
   `[protected, unprotected, payload, signature]`.
2. CBOR-decode `payload`. Validate `module_id`, `digest = "SHA384"`, `timestamp`
   freshness, `pcrs` against your expected enclave image, `certificate`,
   `cabundle`.
3. Walk the cert chain: leaf (`certificate`) ← cabundle reverse order, anchored
   at the **published** AWS Nitro Root G1 (NOT `cabundle[0]`).
4. Verify the COSE_Sign1 ES384 signature using the leaf cert's public key over
   the canonical `Sig_structure1` (`["Signature1", protected, b"", payload]`).
5. Recompute `user_data` from (signing pk, eth, X25519 pk, bridge context) and
   compare with `payload.user_data`.
6. Pin PCR0 (and PCR1/PCR2 if you want OS+kernel pinning) to the
   measurement you got from `nitro-cli describe-eif`.

That's all. Encrypted RPCs after `getAttestation` are HPKE-sealed to the X25519
key in `user_data`, so step 5 is what makes the rest of the protocol safe.

## Live values in this sample

- Module ID: `i-0c6b0e6130507e41f-enc019dfd691b19d9c5`
- Timestamp: `2026-05-06T13:11:01.362Z`
- Signing eth address: `0x8d8394e7678a1d627ef7332feae92e49aeb06fae`
- Encryption pubkey at capture time (X25519, b64): `7pVpg6qAmMmozYe28nQ3q3c2Ato4kCQANxoobwpmf1w=`
- `user_data` (hex): `dd4e525c798b4cb7a89f0f32301fa78bc5cd29a6f5f55ed411c8e59f4e5f530a`
