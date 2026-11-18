# Deployment pipelining

## Receipt waits

A receipt wait is a barrier between sends. A serial apply waits after each transaction. A pipeline apply sends each wave before it waits for the wave's receipts. Transactions in one wave share one barrier. A later wave starts only when its execution dependencies are verified.

The deployer records the number of waves that sent transactions, the number of signed transactions, the Etherplan timings and the elapsed time. Each script transaction outside Etherplan adds one receipt wait. A plan that reuses all resources adds no receipt waits. These counts measure L1 barriers. L2 waits and the critical path must be reported separately; the sum across units is not the critical path.

## Waves and signer lanes

A resource must follow a dependency when its constructor or call reads the dependency's deployed state. An address that is stored without a read does not by itself require a receipt. Such an edge can be removed only after the assumption is reviewed and recorded.

One sender controls each signing key at a time. The writer lock protects applies that share a signer. Calls that use the same key outside Etherplan must finish before the next apply starts. A failed or pending transaction can block all later nonces of that key.

The name contracts are configured before they are activated. All implementation approvals and table approval must complete before the registry selects a registration controller or resolver.

## Confirmation policy

The current backend confirmation depth applies to each wave. A unit is published only after its apply and verification succeed. Pipelining does not reduce this depth.

The planned receipt and finality split will let later waves start at the receipt, then check the configured finality depth before the apply succeeds. This needs journal recovery and reorg tests before use. It is not the current policy.

## Initial state

A fresh forwarding table receives its token rows and fees in its constructor. A fresh deposit subsidy receives the sweep gas ceilings for its intents in its constructor. These values are creation inputs. A change to a creation input can change the CREATE2 address. Compatibility with the earlier empty-constructor deployment state is outside this greenfield change.

The stablecoin withdrawal subsidy receives its pricing in a checked Etherplan owner call. The plain withdrawal subsidy still receives its flow pricing through script sends until the created-contract owner lane is available.

## Deployment plan

Today, each unit has its own project, workspace, saved plan and journal. The workflow orders these units and serializes applies that share keys. Each apply writes a local receipt-wait report. Collection of these records in the workflow report is a separate step.

The planned combined apply will schedule several project and workspace pairs as one graph. Each pair must keep its mixer, state scope and journal scope. L2 token and broadcaster deployment are gates: work that needs neither can run first; Portal deployment follows the locked L2 token. These gates must not be replaced by assumed L2 completion.

## Rehearsal

A deployment rehearsal uses a fresh local chain and local Etherplan state. It must pin its fork block, chain ID and block interval, and report the actual unit shape. Report differences from the reference shape explicitly. A graph estimate or a run of only some units is not a full deployment measurement.
