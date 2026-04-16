# Phase docs

Each phase in the [implementation plan](../implementation_plan.md) has its own doc here, so future work on one phase does not need to load the others.

- [Phase 1 - L1 portal](phase-1-l1-portal.md)
- [Phase 2 - L2 deposit claim](phase-2-l2-claim.md) - done; e2e lives in `packages/l2-contracts/test/e2e/claim.test.ts`
- [Phase 3 - L2 withdrawal](phase-3-l2-withdrawal.md) - done; covered by the same e2e as Phase 2
- [Phase 4 - L1 withdrawal claim](phase-4-l1-withdrawal.md) - done; same e2e as Phase 2 now chains into `Portal.withdraw`
- [Phase 5 - `TEE` class](phase-5-tee.md)
- [Phase 6 - Real enforcement](phase-6-enforcement.md) - flips the `TEE_SEAM:` hooks from stubs to constraints
