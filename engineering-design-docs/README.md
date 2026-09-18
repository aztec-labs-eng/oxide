# Design documentation index

This index lists the canonical design documents. Read only the document that your task needs. For the large documents, use the table of contents and read only the applicable sections.

| Document | Scope | Size |
|---|---|---|
| [oxide.md](./oxide.md) | Core system: TEE co-signed token portal, setup, deposits, transfers, withdrawals, forced migration, and refunds | 54KB, read sections |
| [l1_user_account_management.md](./l1_user_account_management.md) | L1 user accounts: NameRegistry, AccountMetadataRegistry, Resolver, RegistrationController, and NamePortal | 9KB |
| [withdraw_and_execute.md](./withdraw_and_execute.md) | Withdrawals and refunds that commit to an L1 action run by an executor contract | 12KB |
| [fpc_funding.md](./fpc_funding.md) | FPC fee-juice funding from flat cuts on deposits and withdrawals | 5KB |
| [relayer.md](./relayer.md) | Relayer: the L1 operations users broadcast on L2, and how the relayer finds, prices, and executes them | 8KB |
| [multi_token_enclave.md](./multi_token_enclave.md) | **NOT IMPLEMENTED.** One enclave image and one TEE registry for every Oxide token | 16KB |
| [trust_model.md](./trust_model.md) | The trust boundary between attacker-controlled and trusted execution | 2KB |
| [deployment_plans.md](./deployment_plans.md) | Desired state and saved plans: how the planner resolves identities and how an apply uses a saved plan | 12KB |
| [deployment_artifacts.md](./deployment_artifacts.md) | Enclave artifacts: what the build inputs hash covers and when a stored artifact is reused | 8KB |
| [deployment_l2.md](./deployment_l2.md) | L2 deployment identities: the salts the token and the broadcaster commit to, and how a lost deploy recovers | 4KB |
| [runtime_generations.md](./runtime_generations.md) | Runtime generations: which root owns each staging resource | 4KB |
| [resolver_gateway.md](./resolver_gateway.md) | Resolver gateway: the versioned gateway deployment, the live alias and the native bb backend | 4KB |
| [withdrawal_broadcasts.md](./withdrawal_broadcasts.md) | Withdrawal and swap broadcasts: the paired broadcast and how the relayer stores one transaction's operations | 4KB |
| [legacy_wallet_protocols.md](./legacy_wallet_protocols.md) | Legacy wallet protocols: the recovery and registration interfaces a wallet release retains | 4KB |
| [staging_wallet_rollout.md](./staging_wallet_rollout.md) | Staging wallet rollout with existing users: the decision, the checks and the gates | 36KB, read sections |

Untracked documents in this directory are in-flight drafts. Do not treat them as canonical, and do not add them to this index.
Implementation plans are ephemeral. Delete them after the work merges, and do not index them.
