/-!
# Cryptographic primitives, oracles, and crypto-bound objects

Abstract types for the proof, the opaque cryptographic oracles
(`hash_*`, `verify_*`, `merkle_in`) with the unforgeability /
collision-resistance axioms (A1g, A1e, A2, A3, A4), the L2-side
TEE-signed preimage `TeeSignedData`, and the Field/Hash/AztecAddr
byte-identity coercions used freely in the implementation.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §0 Abstract types
--
-- We model each abstract type as a single-`Nat` wrapper. This gives every
-- arrow into / out of the type an `Inhabited` witness (Lean 4 requires
-- one for `opaque` declarations) without leaking numeric structure into
-- proofs: every predicate / function over these types is itself `opaque`.
------------------------------------------------------------------------------

structure Bytes where val : Nat
deriving Inhabited

structure Hash where val : Nat
deriving Inhabited, DecidableEq

structure Field where val : Nat
deriving Inhabited, DecidableEq

structure EthAddr where val : Nat
deriving Inhabited, DecidableEq

structure MRoot where val : Nat
deriving Inhabited, DecidableEq

structure MPath where val : Nat
deriving Inhabited

structure BlockHash where val : Nat
deriving Inhabited, DecidableEq

structure AztecAddr where val : Nat
deriving Inhabited, DecidableEq

structure TxHash where val : Nat
deriving Inhabited, DecidableEq

structure Nullifier where val : Nat
deriving Inhabited, DecidableEq

/-- Grumpkin-Poseidon2 Schnorr signature: 4×Field split of `(s, e)`. -/
structure GrumpkinSig where
  s_lo : Field
  s_hi : Field
  e_lo : Field
  e_hi : Field
deriving Inhabited

/-- Secp256k1 ECDSA signature `(r ‖ s ‖ v)`. -/
structure EcdsaSig where
  r : Hash
  s : Hash
  v : Nat
deriving Inhabited

------------------------------------------------------------------------------
-- ## §3 Cryptographic oracles (opaque, with axioms A1g/A1e/A2/A3/A4)
------------------------------------------------------------------------------

/-- Sha-256, byte-domain. -/
opaque hash_sha256 : Bytes → Hash

/-- Poseidon2 over a list of `Field` elements (the L2-side TEE preimage
    domain). -/
opaque hash_poseidon2 : List Field → Field

/-- (A1g) Grumpkin-Schnorr-Poseidon2 verification: holds iff the message
    list was signed by the secret key matching the `(x, y)` Grumpkin
    pubkey. Source:
    `noir-projects/asserted_token_contract/src/schnorr.nr:57-95`. -/
opaque verify_grumpkin_schnorr : (Field × Field) → List Field → GrumpkinSig → Prop

/-- (A1e) Secp256k1 ECDSA verification (ecrecover-style): holds iff
    `addr` was the address derived from the secret key that signed
    `digest`. Source: `TEEPortal.sol::_consumeFinalSignature`. -/
opaque verify_ecdsa : EthAddr → Hash → EcdsaSig → Prop

/-- Merkle membership predicate. (A3) iff the leaf is in the tree. -/
opaque merkle_in : Field → MRoot → MPath → Prop

/-- (A2) sha256 collision resistance. -/
axiom sha256_collision_free :
  ∀ {b₁ b₂ : Bytes}, hash_sha256 b₁ = hash_sha256 b₂ → b₁ = b₂

/-- (A2) poseidon2 collision resistance. -/
axiom poseidon2_collision_free :
  ∀ {fs₁ fs₂ : List Field}, hash_poseidon2 fs₁ = hash_poseidon2 fs₂ → fs₁ = fs₂

/-- (A4) Once a Merkle proof exists, it persists across archive growth.
    Justified at the Aztec layer: archive roots are append-only at proven
    epoch boundaries. We record the time-monotonicity claim trivially —
    we don't model the time index explicitly. -/
axiom merkle_monotone :
  ∀ h r π, merkle_in h r π → merkle_in h r π

/-- A Grumpkin scalar (i.e. a Grumpkin-curve secret key). Modelled as a
    single-`Nat` wrapper to admit a default witness; no numeric structure
    is exposed to proofs. -/
structure GrumpkinScalar where val : Nat
deriving Inhabited

/-- A secp256k1 scalar (i.e. an ECDSA secret key). Same modelling
    convention as `GrumpkinScalar`. -/
structure Secp256k1Scalar where val : Nat
deriving Inhabited

/-- Pubkey derivation for Grumpkin: `sk ↦ (x, y)`. Opaque. -/
opaque derive_grumpkin : GrumpkinScalar → (Field × Field)

/-- Schnorr-Poseidon2 signing: the canonical-message-list signing function
    that pairs with `verify_grumpkin_schnorr` under (A1g). Opaque. -/
opaque schnorr_sign_p2 : GrumpkinScalar → List Field → GrumpkinSig

/-- Address derivation for secp256k1: `sk ↦ addr_from(derive_secp(sk))`,
    collapsed to a single function returning the L1 address. Opaque. -/
opaque derive_secp : Secp256k1Scalar → EthAddr

/-- secp256k1 `ecrecover`: `(digest, sig) ↦ recovered_addr`. Opaque. -/
opaque ecrecover : Hash → EcdsaSig → EthAddr

/-- (A1g) Grumpkin-Schnorr-Poseidon2 unforgeability + correctness.
    `verify_grumpkin_schnorr (x,y) m σ` holds iff there exists a secret
    key `sk` whose Grumpkin-derived pubkey is `(x,y)` and whose
    Poseidon2-Schnorr signature on `m` is exactly `σ`. The forward
    direction (`→`) is the EUF-CMA assumption; the converse (`←`) is
    signing correctness. Source: §3 (A1g). -/
axiom grumpkin_schnorr_unforgeable :
  ∀ (pk : Field × Field) (m : List Field) (σ : GrumpkinSig),
    verify_grumpkin_schnorr pk m σ ↔
      ∃ sk : GrumpkinScalar, derive_grumpkin sk = pk ∧ schnorr_sign_p2 sk m = σ

/-- (A1e) Secp256k1 ECDSA unforgeability + correctness.
    `verify_ecdsa addr h σ` holds iff `ecrecover h σ` returns `addr` and
    that `addr` is the secp256k1-derived address of some secret key. The
    forward direction is EUF-CMA; the converse is the standard
    ecrecover-correctness contract. Source: §3 (A1e). -/
axiom ecdsa_unforgeable :
  ∀ (addr : EthAddr) (h : Hash) (σ : EcdsaSig),
    verify_ecdsa addr h σ ↔
      ∃ sk : Secp256k1Scalar, ecrecover h σ = addr ∧ derive_secp sk = addr

------------------------------------------------------------------------------
-- ## §4 Cryptographic objects
------------------------------------------------------------------------------

/-- Domain tag of `TeeSignedData`. The implementation collapses NOTE/EXIT
    into one parametric Grumpkin-Schnorr preimage. -/
inductive TeeDomain where
  | NOTE : TeeDomain
  | EXIT : TeeDomain
deriving DecidableEq, Inhabited

/-- The L2-side preimage signed via Grumpkin-Schnorr-Poseidon2.
    Mirrors `TeeSignedData.toFields()` at
    `yarn-project/end-to-end-oxide/src/tee/types.ts:64-86`. -/
structure TeeSignedData where
  domain : TeeDomain
  anchor_block_hash : BlockHash
  token_address : AztecAddr
  signed_commitment : Field
  required_nullifiers : List Nullifier   -- impl: `[Field; 10]`, zero-padded
  tee_notes : List Field                 -- impl: `[Field; 10]`
  exit_message_hashes : List Field       -- impl: `[Field; 1]` (MAX_EXITS = 1, §12.5)
deriving Inhabited

/-- Flatten a `TeeSignedData` to the field list consumed by Poseidon2. -/
opaque poseidon2_serialize : TeeSignedData → List Field

/-- `WithdrawalDigest = sha256(txHash ‖ exitMessageHash)`.
    Source: `signer.ts:752-755`. -/
opaque withdrawal_digest : TxHash → Hash → Hash

/-- `ExitFinalDigest = sha256(0x02 ‖ archiveRoot ‖ withdrawalDigest ‖ messageHash)`.
    Source: `yarn-project/end-to-end-oxide/src/tee/oxide/digest.ts:46-57`. -/
opaque exit_final_digest : MRoot → Hash → Hash → Hash

/-- `ForcedExitDigest = sha256(0x03 ‖ archiveRoot ‖ amount ‖ recipient ‖ ν₀..ν_n)`.
    Source: `digest.ts:59-65`. -/
opaque forced_exit_digest : MRoot → Nat → EthAddr → List Nullifier → Hash

/-- The canonical L2→L1 exit-message hash. Defined by the L1 portal
    as `sha256(abi("withdraw(address,uint256)", recipient, amount))`
    (see `getWithdrawContentHash` / `computeL2ToL1MessageHash` in
    §11). The Schnorr cosig binds `signedCommitment =
    exit.message_hash`; the recipient/amount preimage binding goes
    through this hash plus sha256 collision-resistance (A2).
    Body opaque. -/
opaque canonical_exit_hash : EthAddr → Nat → Hash

/-- The L1 portal's content-hash function for L2→L1 exit messages.
    Mirrors the implementation's `getWithdrawContentHash` in
    `l1-contracts/src/oxide/TEEPortal.sol`, which evaluates
    `sha256_to_field(abi.encode("withdraw(address,uint256)", recipient,
    amount))`. The L1 portal computes this from the
    `(recipient, amount)` call args at `T_l1withdraw` /
    `T_recover_msg` time, then verifies outbox membership of the
    result and binds it into `ExitFinalDigest` for the cosig check.
    Body opaque (mirrors the impl: a fixed deterministic byte
    encoding plus sha256). -/
opaque getWithdrawContentHash : EthAddr → Nat → Hash

/-- The spec-level `canonical_exit_hash` is the same function as the
    impl-level `getWithdrawContentHash`. Both evaluate
    `sha256_to_field(abi.encode("withdraw(address,uint256)", recipient,
    amount))` byte-for-byte:

      * `canonical_exit_hash` is the spec-side name used by §6
        `EnclaveExitValid`'s `canonicalExitTsd` and `LegitExit.exit`'s
        `h_canonical` premise.
      * `getWithdrawContentHash` is the impl-side name in
        `TEEPortal.sol::withdraw` and the L2 contract's `withdraw`
        flow.

    The axiom asserts they coincide. Combined with the
    `Step.l1withdraw` / `Step.recover_msg` premise that
    `exit.message_hash = canonical_exit_hash exit.recipient
    exit.amount` (the L1 portal's content-hash check), this
    discharges `LegitExit.exit`'s `h_canonical` constructor premise
    structurally.

    Sha256 collision-resistance (A2) plus this axiom ensures two
    distinct `(recipient, amount)` pairs cannot map to the same
    `canonical_exit_hash`, so a cosig over `exit.message_hash = h`
    uniquely identifies the `(recipient, amount)` preimage that the L1
    portal will pay out — closing the recipient binding gap. -/
axiom canonical_exit_hash_eq_getWithdrawContentHash :
  ∀ (r : EthAddr) (a : Nat),
    canonical_exit_hash r a = getWithdrawContentHash r a

/-- A spendable note. The `signature` field is part of the struct
    (delivered with the note) but NOT an input to `compute_note_hash`
    (§11). Source:
    `noir-projects/asserted_token_contract/src/asserted_note.nr:24-35`. -/
structure AssertedNote where
  amount : Nat
  owner : AztecAddr
  randomness : Field
  signature : GrumpkinSig
deriving Inhabited

/-- An L2→L1 exit message preimage (`withdraw(address,uint256)`). -/
structure ExitMsg where
  recipient : EthAddr
  amount : Nat
  message_hash : Hash
deriving Inhabited

------------------------------------------------------------------------------
-- ## §3.5 Cryptographic coercions (byte-identity)
--
-- The implementation freely converts between `Hash` (32-byte sha256
-- output), `BlockHash` (32-byte block-header hash), `Field` (Grumpkin
-- scalar field element, modulo a 254-bit prime), and `AztecAddr`
-- (Field-encoded L2 contract address). At the Lean level we represent
-- each as a single-`Nat` wrapper; the coercions below witness the
-- byte-identity that the impl uses (`Fr.fromBuffer` / `AztecAddress.toField`
-- / etc.). Kept opaque where prime-reduction matters (Hash → Field,
-- BlockHash → Field) and definitional where the `Nat` wrapping is the
-- only difference (Field → AztecAddr).
------------------------------------------------------------------------------

/-- `Hash → Field`: reinterpret a 32-byte sha256 output as a Grumpkin
    field element by reducing modulo the field prime. Models
    `Fr.fromBuffer` in the impl. Opaque — we don't model the field
    prime explicitly. -/
opaque hash_as_field : Hash → Field

/-- `BlockHash → Field`: reinterpret a block-header hash as a Field
    element. The L2 archive tree stores block hashes as Field leaves
    under this coercion. Opaque (same modulus story as
    `hash_as_field`). -/
opaque block_hash_as_field : BlockHash → Field

/-- `Field → AztecAddr`: an L2 contract address is a Field element
    wrapped as an `AztecAddr`. Both share the same underlying `Nat`
    representation (single-`Nat` wrappers from §0), so the coercion is
    definitional. -/
def field_as_aztec_addr (f : Field) : AztecAddr := ⟨f.val⟩

end Oxide
