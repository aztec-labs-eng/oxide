# Deployment pipelining

## Receipt waits

A receipt wait is a barrier between sends. A serial apply waits after each transaction. A pipeline apply sends each wave before it waits for the wave's receipts. Transactions in one wave share one barrier. A later wave starts only when its execution dependencies are verified.

The deployer records the number of waves that sent transactions, the number of signed transactions, the Etherplan timings and the elapsed time. Each script transaction outside Etherplan adds one receipt wait. A plan that reuses all resources adds no receipt waits. These counts measure L1 barriers. L2 waits and the critical path must be reported separately; the sum across units is not the critical path.

## Waves and signer lanes

A resource must follow a dependency when its constructor or call reads the dependency's deployed state. An address that is stored without a read does not by itself require a receipt. Such an edge can be removed only after the assumption is reviewed and recorded.

One sender controls each signing key at a time. The writer lock protects applies that share a signer. Named roles map to signing keys. Roles that share an address share its nonce lane. Saved plans pin the role addresses. The operations funder acquires the same signer lease for each L1 funding operation, releases it before L2 waits, and checks the lease before signing. The operator uses its own key. A failed or pending transaction can block all later nonces of that key.

The name contracts are configured before they are activated. All implementation approvals and table approval must complete before the registry selects a registration controller or resolver.

Execution assumptions name the exact constructor argument, call argument or library link and its source line. They suppress a warning only for that reviewed use. They do not add an execution edge. Conditional assumptions are omitted when the plan selects a pinned external. Runtime reads keep their execution edges, including TEE validation, Portal access, price feeds and implementation approval. The graph must contain no unreviewed references.

With fresh local deployments, the reviewed standalone schedules need three waves for the bridge factory, two for bridge periphery, two for accounts and three for name-core. Shared phases can overlap these waves across projects. Removing a store-only edge changes neither a creation input nor a CREATE2 salt.

## Confirmation policy

Waves advance after one canonical receipt. Before apply writes state or reports success, it checks every completed transaction at the configured finality depth. Signer history from another plan still needs that depth. A unit is published only after apply and verification succeed.

A reorg stops the apply and reopens affected verified actions for recovery from their saved signed bytes. A retry restores prerequisites before dependent reservations. A dependent deployment that reverted on the replacement chain needs a new plan. A cached creation proof from an orphaned block cannot prove the replacement receipt.

## Initial state

A fresh forwarding table receives its token rows and fees in its constructor. A fresh deposit subsidy receives the sweep gas ceilings for its intents in its constructor. These values are creation inputs. A change to a creation input can change the CREATE2 address. Compatibility with the earlier empty-constructor deployment state is outside this greenfield change.

Etherplan configures both withdrawal subsidies and the migration subsidy. A call on a constructor-created child uses its declared getter, CREATE nonce and pinned runtime. The parent creation proof must verify that child before the call runs. Deployment does not send separate forwarding-table row writes; fresh rows come from the constructor.

## Deployment plan

The composed workflow uses one shared plan and apply for each of two phases. Phase A deploys the bridge factory, accounts, channel executor and features that bind no bridge. L2 tokens and the channel broadcaster deploy in parallel. Phase B starts after the tokens are locked and the verified Phase A records are available. It deploys the Portals, bridge periphery, bound features, forwarding table and name-core. The resolver foundation runs from preflight on its separate funding lane.

Each project and workspace pair keeps its mixer, CREATE2 salts, local resource IDs, state scope and journal scope. The shared graph names resources by unit. One scheduler reserves nonces and enforces the approved spend ceiling across units. All unit writer locks and distinct signer locks stay held until finality and state writes finish. Durable journal entries keep local IDs; a shared sequence restores the combined order after interruption. Each remote journal keeps its own hash chain, encryption context and real lease fence. A later standalone plan can verify a constructor-created child from that unit's journal.

Prepared bindings are addresses, runtime hashes and source inputs. They are not unit records. A future external must have a runtime pin and an explicit producer. Its address must match the producer contract or the checked address of a creator call. Etherplan verifies that external after the producer completes and before dependents sign. Exact input links also order constructors and calls that read literal addresses from another unit. A verification action consumes no nonce or receipt wait.

Phase B checks the actual token instance and locked class-update delay at the checkpointed L2 tip. The phase gate and saved plan must use the same unit sources. A changed source, scope, backend or foreign state stops before signatures. After the shared apply succeeds, each unit runs read-only verification and publishes its existing record format. That verification requires the completed shared plan hash and reuse of every resource at the planned address. A partial state write can resume the same saved plan; publication waits for the whole apply to succeed. Standalone unit workflows retain their existing deployment mode.

## Predicted addresses

A fresh bridge factory has no published record during preparation. The deployer computes its CREATE2 addresses and simulates its constructors on a disposable L1 fork to obtain runtime hashes. These values are predictions, not deployment proofs. The L2 token can bind the predicted Portal and TeeRegistry before L1 sends complete.

Before a bridge sends to L1, it waits for the verified factory revision and checks every predicted binding against that revision. It also compares the offline Portal prediction with the factory getter. A mismatch stops deployment. Only verified revisions provide publication references and receipt evidence.

The channel deploys its L1 executor and L2 broadcaster in parallel. It publishes only after both finish.

## Rehearsal

A deployment rehearsal uses a fresh local chain and local Etherplan state. It must pin its fork block, chain ID and block interval, and report the actual unit shape. Report differences from the reference shape explicitly. A graph estimate or a run of only some units is not a full deployment measurement.

## Local Etherplan development

The local work uses a packed Etherplan build from the isolated worktree. The committed dependency pin stays at its released version until the Etherplan work is released. The local package and tests stay in .context. A fresh checkout needs that package before it can use the new role, call-target and shared-plan features.
