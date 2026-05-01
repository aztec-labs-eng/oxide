import Oxide.Validation

/-!
# §7 Legit / LegitExit — the rightful-owner inductives

A note `n` is **legit at state s** iff it can be traced through valid
enclave attestations back to an L1 deposit message that has been
honestly consumed on L2. The induction has two arms:

  `claim` — base case (no input notes): the note is minted directly
           from a deposit `m ∈ s.l2.l1_to_l2_msgs` with matching
           amount and stealth-tag.

  `spend` — inductive step: ≥ 1 input note (each itself `Legit s'`
           for some ancestor `s' ⊑ s`), optional deposits (in
           `s.l2.l1_to_l2_msgs`), conservation, all input/deposit
           nullifiers in `s.l2.nullifiers`, signed via `e_sign_note`.

The spend arm uses an *ancestor state* `s' ⊑ s` (§1) explicitly:
this is what makes `Legit.monotone` go through, since `Legit s' n`
can be lifted to `Legit s n` (under monotonicity of the slices that
`Legit` reads).

`LegitExit` is the parallel inductive over exit messages, with two
arms: `exit` for the Schnorr-attested L2→L1 path and `forced` for
the Noir-ZK-attested forced-exit path.
-/

namespace Oxide

open Classical

------------------------------------------------------------------------------
-- ## §7 Legit (inductive)
------------------------------------------------------------------------------

inductive Legit : GlobalState → AssertedNote → Prop where
  /-- (claim) base case: 1 inbox message → 1 minted note. -/
  | claim (s : GlobalState) (n : AssertedNote) (m : L1L2Msg) (secret : Bytes)
          (h_msg : s.l2.l1_to_l2_msgs m = true)
          (h_amt : m.amount = n.amount)
          (h_null : s.l2.nullifiers (nullifier_for_l1_msg m s.portal.l2_bridge) = true)
          (h_stealth :
              -- m's recipient_hash is the stealth-tag of (secret, n.owner)
              -- bound to this rollup's portal/chainId. The portal/chainId
              -- pair is recovered from `s.portal` (l2_bridge / rollup_version
              -- + the L1 portal address embedded in the L2 contract storage).
              ∃ portal chainId,
                m.recipient_hash =
                  stealth_recipient_hash secret n.owner portal chainId)
          (h_claim : ∃ ci : ClaimInputs,
                      EnclaveClaimValid s ci ∧
                      ci.l1_msg = m ∧
                      ci.required_nullifier =
                        nullifier_for_l1_msg m s.portal.l2_bridge ∧
                      ci.amount = n.amount ∧
                      -- the canonical NOTE-domain TeeSignedData for `n`
                      -- includes the claim nullifier in `required_nullifiers`
                      -- and `silo n` in `tee_notes`.
                      ci.required_nullifier ∈
                        (tee_signed_data_for_note n).required_nullifiers ∧
                      silo n ∈ (tee_signed_data_for_note n).tee_notes)
          : Legit s n

  /-- (spend) inductive step: ≥ 1 input note, optionally with deposits,
      with conservation and a NOTE-domain attestation binding `silo n`
      and the input/deposit nullifiers. -/
  | spend (s s' : GlobalState) (h_anc : s' ⊑ s)
          (n : AssertedNote)
          (inputs : List AssertedNote) (deposits : List L1L2Msg)
          (h_inputs_nonempty : inputs ≠ [])
          (h_inputs_legit : ∀ n' ∈ inputs, Legit s' n')
          (h_inputs_nulled : ∀ n' ∈ inputs,
                              s.l2.nullifiers (nullifier_of_note n') = true)
          (h_deposits_l1 : ∀ d ∈ deposits, s.l2.l1_to_l2_msgs d = true)
          (h_deposits_nulled : ∀ d ∈ deposits,
                                 s.l2.nullifiers
                                   (nullifier_for_l1_msg d s.portal.l2_bridge) = true)
          (h_sig : ∃ sp : SpendInputs,
                    sp.input_notes = inputs ∧
                    EnclaveSpendValid s sp ∧
                    -- All input nullifiers in required_nullifiers of n's NOTE preimage:
                    (∀ n' ∈ inputs,
                       nullifier_of_note n' ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    -- All deposit nullifiers in required_nullifiers of n's NOTE preimage:
                    (∀ d ∈ deposits,
                       nullifier_for_l1_msg d s.portal.l2_bridge ∈
                         (tee_signed_data_for_note n).required_nullifiers) ∧
                    -- n's silo'd hash bound in tee_notes:
                    silo n ∈ (tee_signed_data_for_note n).tee_notes)
          : Legit s n

/-- An exit message is **legit at state s** iff it is the exit arm of a
    successful `e_sign_exit` whose input notes are all `Legit s'` for
    some ancestor state `s' ⊑ s`, with conservation, co-output `Legit`
    witnesses, all input/deposit nullifiers in `s.l2.nullifiers`, and
    a valid `EnclaveExitValid` whose canonical exit-message hash binds
    `(e.recipient, e.amount)`.

    Mirrors `Legit.spend`'s shape — the spec form (§7) has
    no claim arm: every exit must consume ≥ 1 input note. The ancestor
    state `s' ⊑ s` lets `LegitExit.monotone` carry through cleanly,
    same as `Legit.monotone`. -/
inductive LegitExit : GlobalState → ExitMsg → Prop where
  /-- (exit) sole constructor for the Schnorr-attested arm. Premises:

        ① `op.spend.input_notes ≠ []` — at least one input note;
        ② every input is `Legit s'` (witnessed at the ancestor state);
        ③ every co-output note `c ∈ op.created` is `Legit s` (post-state
           legitimacy of the change notes);
        ④ every input's nullifier is in `s.l2.nullifiers` (the input
           was spent on L2);
        ⑤ every deposit's L1L2Msg is in `s.l2.l1_to_l2_msgs`, and its
           computed nullifier is in `s.l2.nullifiers` (deposit consumed);
        ⑥ value conservation `Σ inputs + Σ deposits = e.amount + Σ created`;
        ⑦ `EnclaveExitValid s op e σ` — the §6 attestation predicate;
        ⑧ `e.recipient` and `e.amount` match the canonical preimage
           bound by σ via `e.message_hash = canonical_exit_hash
           e.recipient e.amount` (sha256-collision-freeness on the
           message preimage gives uniqueness). -/
  | exit (s s' : GlobalState) (h_anc : s' ⊑ s)
         (e : ExitMsg) (op : OperationContext) (σ : GrumpkinSig)
         (h_in_exits : e ∈ op.exits)
         (h_inputs_nonempty : op.spend.input_notes ≠ [])
         (h_inputs_legit : ∀ n' ∈ op.spend.input_notes, Legit s' n')
         (h_created_legit : ∀ c ∈ op.created, Legit s c)
         (h_inputs_nulled :
             ∀ n' ∈ op.spend.input_notes,
               s.l2.nullifiers (nullifier_of_note n') = true)
         (h_deposits_l1 :
             ∀ d ∈ op.deposits, s.l2.l1_to_l2_msgs d.l1_msg = true)
         (h_deposits_nulled :
             ∀ d ∈ op.deposits,
               s.l2.nullifiers
                 (nullifier_for_l1_msg d.l1_msg s.portal.l2_bridge) = true)
         (h_conservation :
             op.spend.input_notes.foldl (fun acc n => acc + n.amount) 0 +
               op.deposits.foldl (fun acc d => acc + d.amount) 0 =
               e.amount + op.created.foldl (fun acc c => acc + c.amount) 0)
         (h_enclave_valid : EnclaveExitValid s op e σ)
         (h_canonical : e.message_hash = canonical_exit_hash e.recipient e.amount)
         : LegitExit s e

  /-- (forced) post-freeze emergency-recovery arm. Distinct from `exit`
      because the forced-exit path has fundamentally different semantics:
      the source notes are L2-*alive* at freeze time (NOT nullified on
      L2 — the L2 may have stalled or the user simply never initiated a
      withdraw), so they cannot satisfy `exit`'s `h_inputs_nulled :
      s.l2.nullifiers (nullifier_of_note n') = true` premise. There is
      also no Schnorr EXIT-cosig — the L1 verifies a Noir ZK proof
      (`FORCED_EXIT_VERIFIER.verify`) over the public-input contract
      plus an ECDSA over `ForcedExitDigest`.

      Premises (§6 `EnclaveForcedExitValid` + the
      Noir-verifier contract — see `forced_exit_verifier_sound`):

        ① the (recipient, amount) of `e` match the forced-exit context's
           public inputs;
        ② canonical-hash binding `e.message_hash =
           canonical_exit_hash e.recipient e.amount` — synthesized
           since the forced exit has no native L2→L1 message; the
           release-event's identifier is `byNullifiers fctx.nullifiers`
           rather than `byDigest`, so `message_hash` is a tag for
           §8 bookkeeping only;
        ③ the Noir verifier accepts the proof on the supplied public
           inputs `(archive_root, amount, recipient, nullifiers)`. By
           the `forced_exit_verifier_sound` axiom, this implies
           existence of a `Legit s_pre_freeze` chain summing to
           `amount` whose siloed nullifiers exactly match
           `fctx.nullifiers` and are non-included in the frozen
           archive's nullifier tree.

      The Legit chain is *implicit* in the verifier acceptance — the
      axiom existentially provides the inputs, the freeze snap, and
      the s_pre_freeze state. §8's trace induction will unpack the
      existential at use-site to bookkeep disjointness against
      `LegitExit.exit`'s L2-spent inputs (via
      `L6_partition_disjoint_inputs`). -/
  | forced (s : GlobalState) (e : ExitMsg) (fctx : ForcedExitCtx)
           (h_recipient : e.recipient = fctx.recipient)
           (h_amount : e.amount = fctx.amount)
           (h_canonical : e.message_hash = canonical_exit_hash e.recipient e.amount)
           (h_verifier_accepts :
               ForcedExitVerifierAccepts fctx.archive_root fctx.amount
                                         fctx.recipient fctx.nullifiers)
           : LegitExit s e

end Oxide
