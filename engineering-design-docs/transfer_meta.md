# Transfer `meta` encoding

Every private transfer's recipient-encrypted event carries an opaque `meta: [Field; 7]` blob (see [the transfer flow in the oxide design doc](./oxide.md#transfer)). The contract and the enclave pass it through unparsed. The only cross-application convention is the leading codec id, which identifies the format of everything after it; the rest of this doc specifies the reference codec implemented in `@oxide/oxide-lib` (`transfer_meta.ts`).

## Container: 7 fields ↔ 217 bytes

Encodings operate on a flat 217-byte buffer packed 31 bytes per field. Each field's 32-byte big-endian representation keeps byte 0 at zero (so every chunk stays below the BN254 modulus); bytes 1..31 carry the payload.

| Field index | Buffer bytes |
| ----------- | ------------ |
| 0           | 0..30        |
| 1           | 31..61       |
| ...         | ...          |
| 6           | 186..216     |

## Codec id

Bytes 0..2 of the buffer are a 3-byte codec id: the first 3 bytes of sha256 of a namespace string chosen by whoever defines the format. Any application can define its own format under its own namespace without coordination; ~16.7M ids makes accidental collision negligible at realistic codec counts. A decoder that doesn't recognize the id treats the blob as "no meta" (the all-zero blob of a meta-less transfer matches no id). The id is a hint, not authentication: meta is untrusted sender data regardless.

The reference codec's id is `0x1209f8`, from `sha256("oxide:transfer-meta:tlv:v1")[0..3]`. A breaking format change means a new namespace, so a new id.

## Reference codec: buffer layout

| Offset           | Size           | Value        | Meaning                                                              |
| ---------------- | -------------- | ------------ | -------------------------------------------------------------------- |
| 0                | 3              | `0x1209f8`   | Codec id (above).                                                    |
| 3..              | 2 + `len` each | TLV entries  | Repeated `[type: u8][len: u8][value: len bytes]`, back to back.      |
| after last entry | rest           | `0x00` fill  | Type `0x00` terminates; the remainder of the buffer is zero padding. |

Values are read from the flat byte stream, so a value may span field boundaries.

## Entry types

| Type    | Name       | Value encoding                                                                                                                                        |
| ------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0x00`  | terminator | No value; ends parsing.                                                                                                                               |
| `0x01`  | memo       | UTF-8 text.                                                                                                                                           |
| `0x02`  | reference  | A native field element (32-byte canonical big-endian, value below the BN254 modulus), e.g. a Poseidon-hashed invoice id. External 32-byte hashes that exceed the modulus must be hashed into a field by the application. |
| `0x03`+ | reserved   | Future types. Readers skip unknown types via `len` instead of failing to decode the event.                                                            |

The reference is a field element rather than raw bytes so it composes directly with circuits and other Aztec-native identifiers.

## Capacity

217 bytes total, minus 3 codec-id bytes, minus 2 bytes of header per entry. A single value is capped at 212 bytes by the buffer (and at 255 by the u8 `len`). Example: a 16-byte memo plus a reference occupies 3 + (2 + 16) + (2 + 32) = 55 bytes.

Worked example, memo `"hi"` with no reference (hex): `12 09 f8` `01 02 68 69` `00 00 ...`.

## Decoder rules

`meta` is untrusted sender input; a malicious sender must not be able to stall recipient sync. The reference decoder:

- returns "no meta" for any unrecognized codec id, never an error
- bounds-checks every `len` and ends parsing silently on a truncated or overrunning entry
- caps parsing at 32 entries
- keeps the first entry of a duplicated type
- decodes invalid UTF-8 memos with replacement characters instead of throwing
- drops a reference whose length is not 32 or whose value is not canonical

Anything longer than the buffer (e.g. invoice JSON) should travel off-chain, with only its hash in `reference`.
