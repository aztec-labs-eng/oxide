# Transfer `meta` encoding

Every private transfer's recipient-encrypted event carries an opaque `meta: [Field; 7]` blob (see [the transfer flow in the oxide design doc](./oxide.md#transfer)). The contract and the enclave pass it through unparsed; this doc specifies the reference client encoding implemented in `@oxide/oxide-lib` (`transfer_meta.ts`). Applications are free to put anything else in the blob, at the cost of interoperability with wallets that speak this format.

## Container: 7 fields ↔ 217 bytes

The encoding operates on a flat 217-byte buffer packed 31 bytes per field. Each field's 32-byte big-endian representation keeps byte 0 at zero (so every chunk stays below the BN254 modulus); bytes 1..31 carry the payload.

| Field index | Buffer bytes |
| ----------- | ------------ |
| 0           | 0..30        |
| 1           | 31..61       |
| ...         | ...          |
| 6           | 186..216     |

## Buffer layout (format version 0x01)

| Offset | Size        | Value            | Meaning                                                                  |
| ------ | ----------- | ---------------- | ------------------------------------------------------------------------ |
| 0      | 1           | `0x01`           | Format version. Any other value (incl. `0x00`) means "no meta".          |
| 1..    | 2 + `len` each | TLV entries   | Repeated `[type: u8][len: u8][value: len bytes]`, back to back.          |
| after last entry | rest | `0x00` fill | Type `0x00` terminates; the remainder of the buffer is zero padding.     |

Values are read from the flat byte stream, so a value may span field boundaries. A transfer sent without meta emits the all-zero blob, which decodes as "no meta" via the version byte.

## Entry types

| Type   | Name       | Value encoding                                                                                   |
| ------ | ---------- | ------------------------------------------------------------------------------------------------ |
| `0x00` | terminator | No value; ends parsing.                                                                          |
| `0x01` | memo       | UTF-8 text.                                                                                      |
| `0x02` | reference  | Opaque bytes, e.g. a 32-byte invoice/payment id or hash. Full 32-byte values are fine (TLV runs over the byte stream, not per field). |
| `0x03`+ | reserved  | Future types. Readers skip unknown types via `len` instead of failing to decode the event.       |

## Capacity

217 bytes total, minus 1 version byte, minus 2 bytes of header per entry. A single value is capped at 214 bytes by the buffer (and at 255 by the u8 `len`). Example: a 16-byte memo plus a 32-byte reference occupies 1 + (2 + 16) + (2 + 32) = 53 bytes.

Worked example, memo `"hi"` with no reference (hex): `01` `01 02 68 69` `00 00 ...`.

## Decoder rules

`meta` is untrusted sender input; a malicious sender must not be able to stall recipient sync. The reference decoder:

- returns "no meta" for any version byte other than `0x01`, never an error
- bounds-checks every `len` and ends parsing silently on a truncated or overrunning entry
- caps parsing at 32 entries
- keeps the first entry of a duplicated type
- decodes invalid UTF-8 memos with replacement characters instead of throwing

Anything longer than the buffer (e.g. invoice JSON) should travel off-chain, with only its hash in `reference`.
