# L2 deployment identities and recovery

A new Oxide token has an environment and version salt. The SIPA broadcaster has an environment salt and is reused across versions when its artifact is unchanged. Both use universal deployment, default public keys and a zero immutables hash. The funded operator pays for each transaction but does not affect either contract address.

The token address also commits to its class and constructor arguments: the L1 portal and the underlying token's name, symbol and decimals. The deploy reads the L1 chain, Aztec registry, rollup address and rollup version before it writes state or funds an operator. These values must agree with the recorded portal. The deploy uses that portal address directly.

## Completion and retries

The deploy stores the full public instantiation inputs in the version's `l2-instantiation` parameter before its first transaction. A conditional create prevents two different sets of inputs from claiming the version. This parameter fixes the intended identities; it does not prove deployment completion. Changed network, metadata or generated contract inputs require a new version. `--force` does not replace an L2 contract.

Each run reads the published instances from the Aztec node. For the token, it also checks the initialized portal storage value and its hash. Publication alone does not prove initialization. On L1, it reads both the portal's initialized flag and its L2 token binding. A conflicting instance or binding stops the run before a transaction.

A retry publishes only absent instances, completes a published token's missing initializer, and initializes the L1 portal only when required. After these postconditions hold, it writes the token and broadcaster address parameters. A lost transaction response or a failed address write does not require a new contract. A local rollup test exercises publication without initialization, a lost successful L1 initialization response, recovery, and a final run with no new transactions. It uses test proofs; it is not proof of a staging deployment.

## Existing contracts

A recorded token or broadcaster keeps its original address, salt, deployer, public keys and immutables hash. If the token address record is missing but the L1 portal is initialized, the deploy reads the token address from L1. Import validates the instance against the intended contract artifact and constructor arguments. The token must already be initialized to the recorded portal. Import does not initialize or replace external L2 contracts.

For an older class, supply its compiled JSON artifact with `--import-l2-token-artifact <file>` or `--import-l2-broadcaster-artifact <file>` on the first run. The artifact must match the published class. The token must have the supported portal storage layout. The deploy refuses an unknown class instead of assuming that any published address is the intended contract. After import, the saved instance remains the expected identity and the node must continue to report it.

A standard host teardown retains the instantiation record and chain addresses. Complete teardown clears the record with the other L1 and L2 outputs; it does not delete contracts from either chain. Existing publication and routing guards still apply before teardown.

## Current command boundary

The transitional `02-l2 --plan` reads and prints the full instances and their completion state. It makes no account, chain or SSM writes. It requires an existing L1 portal. The desired-state planner will predict the L1 portal first and then use the same L2 prediction functions before either chain deploys.
