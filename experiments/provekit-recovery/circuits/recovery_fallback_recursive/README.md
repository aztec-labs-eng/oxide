# Failed frontend downgrade probe

This directory preserves the attempted Noir beta.19 source adaptation. It does not compile with the current big-number libraries and is not used by the successful proofs. See `results/recovery-recursive-compile-initial.*` and `results/recovery-recursive-compile-ownership.*`.

The compatible pipeline uses the unchanged `../recovery_fallback/` source and its beta.26 ACIR with the pinned frontend backport. Run `run-compatible.sh` from the experiment root.
