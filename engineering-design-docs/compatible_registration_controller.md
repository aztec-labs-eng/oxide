# Compatible registration controller

The v9 registration SIPA reads the registry's active controller when it executes. A controller change can therefore affect an address that a user funded before the change. A new controller must accept that address's original proof, consent, fee terms and account identity.

`CompatibleRegistrationController` keeps the old registry, account factory, name portal, fee token and registration schedule. It selects the legacy path only for registration SIPAs that the pinned old factory records. It checks the clone's committed intent. The legacy path accepts the four-field proof, recovers the original bootstrap signer, deploys or reuses the same account, and checks the old beneficiary list. Signed terms retain the old controller's EIP-712 domain and cannot reuse a nonce already consumed by either controller. The new factory uses the current proof and account-signature path.

The desired graph deploys the compatible controller beside the old one. It can add the new label's funder to the new controller before changing the registry pointer. Reused registry bindings remain read-only unless a transition pins the previous address and code hash. The cutover phase changes only those reviewed pointers after the active service cutover dependencies are complete. A retry accepts the intended pointer and does not repeat the transaction.

This adapter targets the v9 legacy protocol. Solidity tests cover legacy consent, signed terms, beneficiary checks and invalid proofs. Anvil tests cover preparation, pointer changes and retries. A fork rehearsal with actual funded v9 SIPAs remains a release gate. Do not use this controller for an unverified legacy protocol or rewind the pointer after new registrations exist.
