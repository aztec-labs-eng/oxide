# Design documentation index

This index lists the canonical design documents. Read only the document that your task needs. For the large documents, use the table of contents and read only the applicable sections.

| Document                                                         | Scope                                                                                                                   | Size                |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------- |
| [oxide.md](./oxide.md)                                           | Core system: TEE co-signed token portal, setup, deposits, transfers, withdrawals, forced migration, and refunds         | 54KB, read sections |
| [l1_user_account_management.md](./l1_user_account_management.md) | L1 user accounts: NameRegistry, OxideAccount, AccountMetadataRegistry, Resolver, RegistrationController, and NamePortal | 23KB                |
| [withdraw_and_execute.md](./withdraw_and_execute.md)             | Withdrawals and refunds that commit to an L1 action run by an executor contract                                         | 12KB                |
| [fpc_funding.md](./fpc_funding.md)                               | FPC fee-juice funding through the FPCFunder contract                                                                    | 5KB                 |
| [relayer.md](./relayer.md)                                       | Relayer: the L1 operations users broadcast on L2, and how the relayer finds, prices, and executes them                  | 13KB                |
| [subsidy.md](./subsidy.md)                                       | Subsidies: the relayer transaction they pay for, and why liveness and no farming hold                                   | 5KB                 |
| [trust_model.md](./trust_model.md)                               | The trust boundary between attacker-controlled and trusted execution                                                    | 2KB                 |
| [resolver_gateway.md](./resolver_gateway.md)                     | Resolver gateway: the versioned gateway deployment, the live alias and the native bb backend                            | 4KB                 |
| [migration_tests.md](./migration_tests.md)                       | Inter-rollup migration tests: each pull request moves user funds from every old release to the code under test          | 16KB                |
| [TERMINOLOGY.md](./TERMINOLOGY.md)                               | Exit, refund, withdrawal, withdrawal initiation and withdrawal finalization, and how they relate                        | 1KB                 |
| [deploy_pipelining.md](./deploy_pipelining.md)                   | Deployment waves, receipt waits, signer lanes, confirmation policy and the combined-plan target                           | 3KB                 |

Untracked documents in this directory are in-flight drafts. Do not treat them as canonical, and do not add them to this index.
Implementation plans are ephemeral. Delete them after the work merges, and do not index them.
