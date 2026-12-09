# Glossary

**Anchor block hash.** The L2 block that an operation is proven against. A note can be spent only if its anchor is an ancestor of the current chain.

**Archive root.** The root of Aztec's tree of block headers. L1 trusts an archive root when its checkpoint is proven.

**Attestation.** A COSE-Sign1 document that AWS Nitro hardware signs. It proves that an enclave with a given PCR0 made a given set of public keys.

**Bridge factory.** The contracts that all bridges of one enclave image share: a `TeeRegistry`, a `PortalFactory`, the refund verifiers, and the `CertManager` and `NitroValidator`.

**Bridges manifest.** The published JSON files that list each deployment's portals, L2 tokens, `TeeRegistry` and enclave URL.

**Capsule.** Data that a wallet passes into an Aztec transaction from outside. Oxide uses capsules for enclave signatures and for the token's immutables.

**DA components.** The validity conditions (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`, `teeMetadata`) that a transaction publishes, so that later enclaves can check its notes.

**Enclave.** An AWS Nitro Enclave that runs the Oxide signer. It is stateless.

**Executor.** The L1 contract that a withdrawal or refund names. The portal sends it the tokens and calls it with the user payload.

**Freeze.** A permanent switch. It records the last proven checkpoint, closes deposits and opens the refunds.

**Migration signature.** The owner's signature over `H(executor, userPayloadHash)`. Each refund needs it.

**NHK.** Nullifier hiding key. The enclave authorizes spends from knowledge of the owner's NHK.

**PCR0.** The measurement (hash) of an enclave image. A `TeeRegistry` stores `keccak256(PCR0)` and accepts only that image.

**Portal link.** An L1 portal, its L2 token and its `TeeRegistry`. Each sealed request names one, and each signature commits to it.

**Prover tip.** The part of a withdrawal that pays the first prover of the checkpoint that holds it.

**Recipient commitment.** The hash of a deposit's `sharedSecretSalt` and Aztec recipient. It hides the recipient on L1.

**Relayer.** Software that sends Ethereum transactions for users, for a payout. It is zk.money periphery.

**SIPA.** Segregated incoming payment address. A counterfactual L1 deposit address that a zk.money name resolves to.

**Shared secret salt.** The high-entropy salt in a recipient commitment. The depositor and the recipient both know it.

**TeeRegistry.** The L1 contract that registers enclaves that run its one PCR0.

**User payload.** The bytes that a withdrawal or refund commits to by hash. The executor reads them, for example the recipient and the relayer's tip.
