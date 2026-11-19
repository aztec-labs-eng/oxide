# Deployment pipelining

## Receipt waits

A receipt wait is a barrier between sends. A serial apply waits after each transaction. A pipeline apply sends each wave before it waits for the wave's receipts. Transactions in one wave share one barrier. A later wave starts only when its execution dependencies are verified.

The deployer records the number of waves that sent transactions, the number of signed transactions, the Etherplan timings and the elapsed time. Each script transaction outside Etherplan adds one receipt wait. A plan that reuses all resources adds no receipt waits. These counts measure L1 barriers. L2 waits and the critical path must be reported separately; the sum across units is not the critical path.

## Waves and signer lanes

A resource must follow a dependency when its constructor or call reads the dependency's deployed state. An address that is stored without a read does not by itself require a receipt. Such an edge can be removed only after the assumption is reviewed and recorded.

One sender controls each signing key at a time. The writer lock protects applies that share a signer. Named roles map to signing keys. Roles that share an address share its nonce lane. Saved plans pin the role addresses. The operations funder acquires the same signer lease for each L1 funding operation, releases it before L2 waits, and checks the lease before signing. The operator uses its own key. A failed or pending transaction can block all later nonces of that key.

The name contracts are configured before they are activated. All implementation approvals and table approval must complete before the registry selects a registration controller or resolver.

Execution assumptions name the exact constructor argument, call argument or library link and its source line. They suppress a warning only for that reviewed use. They do not add an execution edge. Conditional assumptions are omitted when the plan selects a pinned external. Runtime reads keep their execution edges, including TEE validation, Portal access, price feeds and implementation approval. The graph must contain no unreviewed references.

With fresh local deployments, the reviewed standalone schedules need three waves for the bridge factory, two for bridge periphery, two for accounts and three for name-core. One complete root can overlap independent work across module instances. Removing a store-only edge changes neither a creation input nor a CREATE2 salt.

## Confirmation policy

Waves advance after one canonical receipt. Before apply writes state or reports success, it checks every completed transaction at the configured finality depth. Signer history from another plan still needs that depth. A unit is published only after apply and verification succeed.

A reorg stops the apply and reopens affected verified actions for recovery from their saved signed bytes. A retry restores prerequisites before dependent reservations. A dependent deployment that reverted on the replacement chain needs a new plan. A cached creation proof from an orphaned block cannot prove the replacement receipt.

## Initial state

A fresh forwarding table receives its token rows and fees in its constructor. A fresh deposit subsidy receives the sweep gas ceilings for its intents in its constructor. These values are creation inputs. A change to a creation input can change the CREATE2 address. Compatibility with the earlier empty-constructor deployment state is outside this greenfield change.

Etherplan configures both withdrawal subsidies and the migration subsidy. A call on a constructor-created child uses its declared getter, CREATE nonce and pinned runtime. The parent creation proof must verify that child before the call runs. Deployment does not send separate forwarding-table row writes; fresh rows come from the constructor.

## Deployment plan

The composed workflow uses one complete Etherplan root for the bridge factory, accounts, channel executor, Portals, bridge periphery, selected features, forwarding table and name-core. Each selected unit is a module instance. Required L2 tokens and the channel broadcaster finish before the complete L1 plan. Image builds, predictions and resolver preparation can run earlier.

The root workspace belongs to the deployment ID. It owns one resource graph, backend scope, state, journal, saved-plan store and writer lock. Roles that share a key share a nonce lane and spend limit. Module call paths qualify logical resource IDs. Explicit mixers, salts and constructor inputs retain physical addresses. Unit records are publication views of the root result.

The Oxide adapter makes isolated module source snapshots from the reusable project definitions and generated rows. It passes declared inputs between instances. It removes observations of contracts owned by another instance and replaces them with symbolic bindings to public outputs. It does not discover producers by matching predicted contract addresses. Real chain externals remain observations. The generated root sources remain available for review.

A Portal creator has a checked postcondition at its predicted Portal address. An owned Portal resource also pins its artifact and runtime. It is verified after creation and before consumers sign. A verification step sends no transaction. Accounts and table outputs carry the initialization calls required by their consumers. Other output dependencies remain specific to their declared producer.

The complete root checks the actual token instance and locked class-update delay at the checkpointed L2 tip before planning and before applying a saved plan. Changed compiled module inputs, outputs or readiness stop saved-plan apply before signing. Once the root owns a contract, omitting it blocks future planning, including a source that removes its final module call. A new plan also checks declared consumers of a changed output. This does not prove undeclared contract compatibility.

Publication requires the completed root hash, successful root state and live verification at the same addresses. A unit view has no apply operation or separate state writer. Unit records retain their existing fields and add the owning root workspace. Standalone workflows reject writes to root-owned units. The first root deployment needs fresh unit IDs; existing per-unit state needs a separate migration design. A failed root cannot publish a successful subset. State records the journal boundary of its successful root commit. Newer journal work blocks publication through an older root hash until the complete root commits again.

## Predicted addresses

A fresh bridge factory has no published record during preparation. The deployer computes its CREATE2 addresses and simulates its constructors on a disposable L1 fork to obtain runtime hashes. These values are predictions, not deployment proofs. The L2 token can bind the predicted Portal and TeeRegistry before L1 sends complete.

The complete root owns the predicted factory and the Portal creation call. After success, the bridge publisher checks the verified factory revision and compares the offline Portal prediction with the factory getter. A mismatch stops deployment. Only verified revisions provide publication references and receipt evidence.

The channel broadcaster is checked before the complete L1 root. Channel publication checks both the broadcaster and the root-owned executor.

## Rehearsal

A deployment rehearsal uses a fresh local chain and local Etherplan state. It must pin its fork block, chain ID and block interval, and report the actual unit shape. Report differences from the reference shape explicitly. A graph estimate or a run of only some units is not a full deployment measurement.

## Local Etherplan development

The local work uses a packed Etherplan build from the isolated worktree. The committed dependency pin stays at its released version until the Etherplan work is released. The local package and tests stay in .context. A fresh checkout needs that package before it can use the new role, call-target and module features.
