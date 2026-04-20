# Phase docs

Each phase in the [implementation plan](../implementation_plan.md) has its own doc here, so future work on one phase does not need to load the others.

If you only want the current remaining work, start with [`../TODO.md`](../TODO.md).

The phase docs below are a mix of:

- completed implementation notes with historical reference sketches
- current TEE design notes

For the current TEE-over-Noir model, the authoritative actionable list is
`TODO.md`, not the older per-phase sketches.

- [Phase 1 - L1 portal](phase-1-l1-portal.md)
- [Phase 2 - L2 deposit claim](phase-2-l2-claim.md) - done; e2e lives in `packages/l2-contracts/test/e2e/claim.test.ts`
- [Phase 3 - L2 withdrawal](phase-3-l2-withdrawal.md) - done; covered by the same e2e as Phase 2
- [Phase 4 - L1 withdrawal claim](phase-4-l1-withdrawal.md) - done; same e2e as Phase 2 now chains into `Portal.withdraw`
- [Phase 5 - `TEE` class](phase-5-tee.md) - original design/reference doc; parts are historical
