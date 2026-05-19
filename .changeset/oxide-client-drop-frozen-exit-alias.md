---
"@oxide/oxide-client": patch
"@oxide/tee": patch
"@oxide/tee-enclave": patch
---

Drop the `signFrozenExitFinalization` RPC method / `TeeSigner` interface entry. It was a pass-through to `signExitFinalization` — identical input, identical output, identical digest — kept around only because the L1 portal has two entry points (`withdraw` and `withdrawPendingMessage`). Whether the call drives the normal-withdraw or frozen-withdraw entry point is decided by which archive root the caller binds (`rollup.archiveAt(checkpoint)` vs `portal.getFreezeArchive()`); the TEE signing path is the same. Removes one RPC method from the enclave's surface and drops the `frozen: boolean` parameter from `oxide-client`'s internal `signWithdrawFinalization` helper. Public `l1Ops.withdrawPendingMessage` / `l1Ops.withdrawPublishedPendingMessage` are unchanged.
