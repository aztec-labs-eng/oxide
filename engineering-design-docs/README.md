# Design documentation index

This index lists the canonical design documents. Read only the document that your task needs. For the large documents, use the table of contents and read only the applicable sections.

| Document                                                         | Scope                                                                                                                   | Size                |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------- |
| [oxide.md](./oxide.md)                                           | Core system: TEE co-signed token portal, setup, deposits, transfers, withdrawals, forced migration, and refunds         | 54KB, read sections |
| [withdraw_and_execute.md](./withdraw_and_execute.md)             | Withdrawals and refunds that commit to an L1 action run by an executor contract                                         | 12KB                |
| [relayer.md](./relayer.md)                                       | Relayer: the L1 operations users broadcast on L2, and how the relayer finds, prices, and executes them                  | 13KB                |
| [subsidy.md](./subsidy.md)                                       | Subsidies: the relayer transaction they pay for, and why liveness and no farming hold                                   | 5KB                 |
| [trust_model.md](./trust_model.md)                               | The trust boundary between attacker-controlled and trusted execution                                                    | 2KB                 |
| [TERMINOLOGY.md](./TERMINOLOGY.md)                               | Exit, refund, withdrawal, withdrawal initiation and withdrawal finalization, and how they relate                        | 1KB                 |

Untracked documents in this directory are in-flight drafts. Do not treat them as canonical, and do not add them to this index.
Implementation plans are ephemeral. Delete them after the work merges, and do not index them.
