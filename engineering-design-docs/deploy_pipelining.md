# Deployment pipelining

## Receipt waits

A receipt wait is a barrier between sends. A serial apply waits after each transaction. A pipeline apply sends each wave before it waits for the wave's receipts. Transactions in one wave share one barrier. A later wave starts only when its execution dependencies are verified.

The deployer records the number of waves that sent transactions, the number of signed transactions, the Etherplan timings and the elapsed time. Each script transaction outside Etherplan adds one receipt wait. A plan that reuses all resources adds no receipt waits. These counts measure L1 barriers. L2 waits and the critical path must be reported separately; the sum across units is not the critical path.

## Waves and signer lanes

A resource must follow a dependency when its constructor or call reads the dependency's deployed state. An address that is stored without a read does not by itself require a receipt. Such an edge can be removed only after the assumption is reviewed and recorded.

One sender controls each signing key at a time. The writer lock protects applies that share a signer. Named roles map to signing keys. Roles that share an address share its nonce lane. Saved plans pin the role addresses. The operations funder acquires the same signer lease for each L1 funding operation, releases it before L2 waits, and checks the lease before signing. The operator uses its own key. A failed or pending transaction can block all later nonces of that key.

The name contracts are configured before they are activated. All implementation approvals and table approval must complete before the registry selects a registration controller or resolver.

## Confirmation policy

Waves advance after one canonical receipt. Before apply writes state or reports success, it checks every completed transaction at the configured finality depth. Signer history from another plan still needs that depth. A unit is published only after apply and verification succeed.

A reorg stops the apply and reopens affected verified actions for recovery from their saved signed bytes. A retry restores prerequisites before dependent reservations. A dependent deployment that reverted on the replacement chain needs a new plan. A cached creation proof from an orphaned block cannot prove the replacement receipt.

## Initial state

A fresh forwarding table receives its token rows and fees in its constructor. A fresh deposit subsidy receives the sweep gas ceilings for its intents in its constructor. These values are creation inputs. A change to a creation input can change the CREATE2 address. Compatibility with the earlier empty-constructor deployment state is outside this greenfield change.

Etherplan configures both withdrawal subsidies and the migration subsidy. A call on a constructor-created child uses its declared getter, CREATE nonce and pinned runtime. The parent creation proof must verify that child before the call runs. Deployment does not send separate forwarding-table row writes; fresh rows come from the constructor.

## Deployment plan

Today, each unit has its own project, workspace, saved plan and journal. The workflow uses data dependencies. Preflight selects the L2 for the channel and resolver foundation. Each feature waits only for verified bridge revisions that its seed binds. Unit work overlaps; backend signer leases serialize sends that share keys. Portal creation is a checked owner call. Its postcondition reads the locked token at the predicted Portal address; its publication proof still requires the factory creation event and matching runtime. Each apply writes a local receipt-wait report. Collection of these records in the workflow report is a separate step.

The planned combined apply will schedule several project and workspace pairs as one graph. Each pair must keep its mixer, state scope and journal scope. L2 token and broadcaster deployment are gates: work that needs neither can run first; Portal deployment follows the locked L2 token. These gates must not be replaced by assumed L2 completion.

## Predicted addresses

A fresh bridge factory has no published record during preparation. The deployer computes its CREATE2 addresses and simulates its constructors on a disposable L1 fork to obtain runtime hashes. These values are predictions, not deployment proofs. The L2 token can bind the predicted Portal and TeeRegistry before L1 sends complete.

Before a bridge sends to L1, it waits for the verified factory revision and checks every predicted binding against that revision. It also compares the offline Portal prediction with the factory getter. A mismatch stops deployment. Only verified revisions provide publication references and receipt evidence.

The channel deploys its L1 executor and L2 broadcaster in parallel. It publishes only after both finish.

## Rehearsal

A deployment rehearsal uses a fresh local chain and local Etherplan state. It must pin its fork block, chain ID and block interval, and report the actual unit shape. Report differences from the reference shape explicitly. A graph estimate or a run of only some units is not a full deployment measurement.

## Local Etherplan development

The local work uses a packed Etherplan build from the isolated worktree. The committed dependency pin stays at its released version until the Etherplan work is released. The local package and tests stay in .context. A fresh checkout needs that package before it can use the new role and call-target features.
