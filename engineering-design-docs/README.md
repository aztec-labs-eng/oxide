# Design documentation index

This index lists the canonical design documents. Read only the document that your task needs. For the large documents, use the table of contents and read only the applicable sections.

| Document                                             | Scope                                                                                                                        | Size                |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| [oxide.md](./oxide.md)                               | Core system: TEE co-signed token portal, setup, deposits, transfers, withdrawals, forced migration, and refunds              | 54KB, read sections |
| [withdraw_and_execute.md](./withdraw_and_execute.md) | Withdrawals and refunds that commit to an L1 action run by an executor contract                                              | 12KB                |
| [trust_model.md](./trust_model.md)                   | The trust boundary between attacker-controlled and trusted execution                                                         | 5KB                 |
| [verified_portal.md](./verified_portal.md)           | A portal that takes a deposit only with an authorization from Aztec: the message, its check on L1, and what the check trusts | 9KB                 |
| [TERMINOLOGY.md](./TERMINOLOGY.md)                   | Exit, refund, withdrawal, withdrawal initiation and withdrawal finalization, and how they relate                             | 1KB                 |

Untracked documents in this directory are in-flight drafts. Do not treat them as canonical, and do not add them to this index.
Implementation plans are ephemeral. Delete them after the work merges, and do not index them.
