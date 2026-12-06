# Glossary

**Anchor block hash.** The L2 block an operation is proven against. A note is only spendable if its anchor is an ancestor of the current chain.

**Archive root.** The root of Aztec's tree of block headers. L1 trusts an archive root once its checkpoint is proven.

**Attestation.** A COSE-Sign1 document signed by AWS Nitro hardware, proving that an enclave with a given PCR0 generated a given set of public keys.

**Capsule.** Data passed into an Aztec transaction from outside, here used for enclave signatures and validity conditions.

**DA components.** The validity conditions (`requiredNullifiers`, `teeNotes`, `withdrawalMessageHashes`, `teeMetadata`) a transaction publishes so later enclaves can check its notes.

**Enclave.** An AWS Nitro Enclave running the Oxide signer. Stateless, and anyone can run one.

**Env registry.** A JSON document per environment listing each version's portal, L2 token, rollup version, enclave URL and SIPA broadcaster.

**Freeze.** A one-way switch that snapshots the last proven state, closes deposits and opens the refund paths.

**Message secret.** The salt in a deposit's `recipientHash`. Whoever knows it, plus the recipient's keys, can claim the deposit.

**NHK.** Nullifier hiding key. The enclave authorises spends from knowledge of the owner's NHK.

**PCR0.** The measurement (hash) of an enclave image. The portal allow-lists `keccak256(PCR0)`.

**Processor tip.** Part of a withdrawal or refund paid to whoever submits it on L1.

**Prover tip.** Part of a withdrawal paid to the prover whose proof first made it consumable.

**Relayer.** Permissionless software that sweeps stealth deposits and finalises tipped withdrawals for rewards.

**Reward Pool.** The L1 contract that routes tipped operations to a portal and pays processors and provers.

**SIPA.** Segregated Incoming Payment Address. A counterfactual L1 deposit address bound to a hidden recipient.

**Subsidy manager.** An L1 contract that tops up relayer rewards so operations stay profitable when gas is expensive.

**TPK.** The owner's tagging public key, used to authorise refunds.
