# Design documentation index

This index lists the canonical design documents. Read only the document that your task needs. For the large documents, use the table of contents and read only the applicable sections.

| Document | Scope | Size |
|---|---|---|
| [oxide.md](./oxide.md) | Core system: TEE co-signed token portal, setup, deposits, transfers, withdrawals, forced migration, and refunds | 54KB, read sections |
| [l1_user_account_management.md](./l1_user_account_management.md) | L1 user accounts: NameRegistry, AccountMetadataRegistry, Resolver, RegistrationController, and NamePortal | 9KB |
| [withdraw_and_execute.md](./withdraw_and_execute.md) | **NOT IMPLEMENTED.** Finalized design for withdrawals that commit to an L1 action run by an executor contract | 12KB |
| [fpc_funding.md](./fpc_funding.md) | FPC fee-juice funding from flat cuts on deposits and withdrawals | 5KB |
| [l1_operations.md](./l1_operations.md) | L1 operation broadcast: a permissionless channel to execute refunds from frozen rollup versions | 4KB |
| [trust_model.md](./trust_model.md) | The trust boundary between attacker-controlled and trusted execution | 2KB |

Untracked documents in this directory are in-flight drafts. Do not treat them as canonical, and do not add them to this index.
Implementation plans are ephemeral. Delete them after the work merges, and do not index them.
