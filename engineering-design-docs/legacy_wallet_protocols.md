# Legacy wallet protocol interfaces

A wallet release can retain an existing staging deployment. The source tuple selects its SIPA recovery protocol and broadcaster class. A new wallet build must not infer those protocols from its bundled artifacts.

The L1 package exposes `encodeLegacyRegistrationProofs` for the original four-field registration proof. `encodeRegistrationProofs` encodes the new proof, which also carries the bootstrap address. Legacy consent signs the original registration digest. The new controller verifies the account signature with its personal-sign domain.

`buildSipaDeployAndSweepOperation` accepts either the legacy recovery-address arguments or the recovery-commitment arguments. It selects the matching factory selector from that explicit argument shape. It does not probe a failed transaction and retry with another protocol.

The client package exposes `broadcastLegacySipa` and `broadcastLegacyL1Operation` for historical broadcasters without operation conditions. The existing broadcast functions retain the condition argument. Callers must load the artifact that matches the selected source instance and choose the matching call format. A legacy operation remains subject to the authorization and settlement rules of its original contracts.

Keep historical tuples, artifact classes and recovery keys available while they have outstanding obligations. Publishing a wallet does not change an old tuple's capabilities.
