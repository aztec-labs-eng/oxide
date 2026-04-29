import Lake
open Lake DSL

-- Standalone Lake project. No mathlib dependency on purpose:
-- the proofs here use only Lean 4 core (List, Option, Function, etc.),
-- which keeps the build self-contained and the trust footprint small.
package «oxide» where

@[default_target]
lean_lib «Oxide» where
  -- Single-file library at `Oxide/Oxide.lean`.
  roots := #[`Oxide.Oxide]
