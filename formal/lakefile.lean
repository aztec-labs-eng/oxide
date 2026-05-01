import Lake
open Lake DSL

-- Standalone Lake project. No mathlib dependency on purpose:
-- the proofs here use only Lean 4 core (List, Option, Function, etc.),
-- which keeps the build self-contained and the trust footprint small.
package «oxide» where

@[default_target]
lean_lib «Oxide» where
  -- Library at `Oxide/`. The umbrella `Oxide.Oxide` re-exports
  -- everything; each section file under `Oxide/*.lean` is a
  -- separate module discovered via the submodule glob.
  roots := #[`Oxide.Oxide]
  globs := #[.submodules `Oxide]
