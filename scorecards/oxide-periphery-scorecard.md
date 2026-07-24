# Oxide Periphery - Scorecard

## Overview

1. **Component group:** Oxide Periphery
2. **Owner:** Alvaro
3. **Backup owner:** none
4. **Component group status:** RED
5. **Last reviewed:** 2026-07-24

## Component Description

The convenience layer around the portal. Stealth deposits to names (SIPA addresses + deposit `Pool`), tipped deposits and withdrawals with their subsidy managers and fee store, the `AccountRegistry` CCIP-read resolver with the resolver circuit and its pinned verifier, and the ERC-4337 stack (`OxideAccount`, and factory) that sponsors name registration. We omit the account service (and its dependencies, like the domain owner key) and `OxidePaymaster`: they are samples for the app team to base the real service on. We also omit the resolver (and its keys and entries) and relayer services which have their own scorecards.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - SIPA stealth deposit addresses + deposit `Pool` (permissionless sweeps, tipped deposits)
   - `AccountRegistry`, `sipa_broadcaster` L2 contract
   - Resolver circuit (`resolver_circuit`) proved by the resolver service, verified on L1 by the pinned verifier
   - ERC-4337 stack: `OxideAccount` + factory (account used for name registration)
   - Tipped withdrawals and prover rewards: `OperationExecutor`, subsidy managers, prover-claim submitters
   - Clientside library (oxide-client)

2. **Indirect:**
   - Subsidies and fee store
   - Chainlink ETH/USD pricing of tips and subsidies
   - Resolver
   - ENS wiring pointing the env's name at the registry
   - Relayer

## Relevant User Journeys

- Get registered by name
- Deposit to name
- Withdraw to L1
- Withdraw after freeze
- Move to a new portal version

## Tier

1. **Tier:** 0
2. **Justification:** Pools hold user deposits before they reach the portal and subsidy reserves hold protocol funds, so a bug in sweep or tip accounting results in loss of funds. A soundness bug in the resolver circuit or its pinned verifier would let an attacker bind a name to their own keys and misdirect deposits.

## CI/CD

1. Time from "change lands in `main`" to deployed
   1. **Value:** to dev: manual, 1 hour; to prod: n/a
   2. **Status:** RED
   3. **Justification:** No automatic CD set up.
2. Rollback last tested
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:**
3. Change failure rate (% of deploys leading to rollback or incident)
   1. **Value:** occasional
   2. **Status:** YELLOW
   3. **Justification:** The deploy scripts fail occasionally.

## Security

1. Secrets securely and consistently handled?
   1. **Value:** partially
   2. **Status:** YELLOW
   3. **Justification:** Keys (subsidy manager owner, pool owner) live in AWS Secrets Manager with no rotation.
2. Who can touch prod? Least-privilege behind SSO+MFA?
   1. **Value:** unknown
   2. **Status:** RED
   3. **Justification:** Unknown in prod
3. Date of last open HIGH/CRITICAL finding (LabsBox / audits) _(record the date, derive "days since", decide on status)_
   1. **Value:** 2026-07-22
   2. **Status:** RED
   3. **Justification:** [Less than a week without a HIGH](https://linear.app/aztec-labs/issue/OX-892/deposit-subsidy-manager-griefing-vector)

## Observability

1. Does every critical user journey through this component/group have an SLO-backed alert?
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** no alerts
2. Alerts are actionable (minimal or filter-able spam)
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** no alerts
3. Time to root cause tooling: alert → offending request/trace/log in one tool? Trace coverage on the critical path is the proxy.
   1. **Value:** no
   2. **Status:** YELLOW
   3. **Justification:** State is public on chain

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:** No load test of sweep throughput or subsidy reserve depletion against expected peak.
2. Presumed bottleneck is named and monitored
   1. **Value:** not monitored
   2. **Status:** RED
   3. **Justification:** Subsidy reserve depletion is the presumed bottleneck; nothing monitors the reserves.
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** hours
   2. **Status:** YELLOW
   3. **Justification:** Manual top up of subsidy managers

## Resilience

**Acronyms:**

- RTO (recovery time objective): how long until the thing works again
- RPO (recovery point objective): how much data you can lose
- SPOF (single point of failure): anything without redundancy whose loss takes the component down

1. Degradation behavior: when this group (or its dependencies) fail, what does the user see?
   1. **Value:** graceful degradation
   2. **Status:** YELLOW
   3. **Justification:** Lack of subsidy might have relayers forget about deposits due to unprofitability: funds still recoverable.
2. Last tested RTO / RPO _(date last restore/failover drill actually happened)_
   1. **Value:** RTO: never tested on prod, RPO: never tested on prod
   2. **Status:** RED
   3. **Justification:** No tooling to restore state on a new account registry.
   4. **Objectives**
      - **Recovery time objective**: Hours
      - **Recovery point objective**: all state on-chain
3. SPOF count _(single instances, single-AZ resources, singleton cron jobs, single humans who alone understand it)_
   1. **Value:** 1
   2. **Status:** YELLOW
   3. **Justification:** The pool owner key. The subsidy managers can be redeployed and should work autonomously even if the key is lost.

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. Ethereum L1 - external - when it fails: no sweeps, tipped deposits/withdrawals or registrations execute
2. Aztec rollup - external - when it halts: no SIPA broadcasts or L2-side registration
3. Oxide core - internal - when frozen / over caps: pooled deposits must exit via the portal refund paths; tipped withdrawals stop
4. Resolver - internal - when it fails: names can't be resolved, so no new deposits to names; funds in flight unaffected
5. Relayer - internal - when it fails: pooled deposits are not swept and tipped withdrawals are not processed until someone relays
6. Chainlink ETH/USD feed - external - when stale or halted: subsidies misprice or revert, stalling relayed deposits or overpaying from reserves
