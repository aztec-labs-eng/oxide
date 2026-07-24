# Oxide core - Scorecard

## Overview

1. **Component group:** Oxide core
2. **Owner:** Alvaro
3. **Backup owner:** none
4. **Component group status:** red
5. **Last reviewed:** 2026-07-24

## Component Description

The `OxidePortal` L1 contract escrows deposits, pays out withdrawals and refunds, and enforces the freeze. The `oxide_token` L2 contract represents portalled assets as private notes signed by the TEE. Includes the refund circuits and their generated on-chain verifiers. We omit the TEE registration parts of these contracts as that is covered in the TEE scorecard.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - `OxidePortal` entrypoints (deposit, withdraw, processWithdrawal, freeze, the three refund flows, TEE registration)
   - `oxide_token` L2 contract calls via `oxide-client`
   - Refund circuits (`frozen_notes_refund`, `frozen_deposit_refund`) proved client-side, verified on L1

2. **Indirect:**
   - L1L2 messages (deposit, withdrawals)
   - Escrow, caps and tip accounting
   - Recipient-side note sync validation and commitment derivation in `oxide-lib`

## Relevant User Journeys

- Deposit to name
- Transfer on L2
- Withdraw to L1
- Withdraw after freeze
- Move to a new portal version

## Tier

1. **Tier:** 0
2. **Justification:** The portal holds all deposited value, so a bug in escrow, withdrawal or refund verification results in loss of funds.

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
   1. **Value:** yes
   2. **Status:** GREEN
   3. **Justification:** No secrets
2. Who can touch prod? Least-privilege behind SSO+MFA?
   1. **Value:** nobody
   2. **Status:** GREEN
   3. **Justification:** Permissionless
3. Date of last open HIGH/CRITICAL finding (LabsBox / audits) _(record the date, derive "days since", decide on status)_
   1. **Value:** 2026-07-23
   2. **Status:** RED
   3. **Justification:** [Less than a week without a HIGH](https://linear.app/aztec-labs/issue/OX-910/oxide-frozen-note-refund-discovery-aborts-above-64-notes-permanently)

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
   2. **Status:** RED
   3. **Justification:** No observability. Might be hard to get observability.

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:** No load test of deposit/transfer/withdrawal throughput against caps or L1/L2 gas limits.
2. Presumed bottleneck is named and monitored
   1. **Value:** not monitored
   2. **Status:** RED
   3. **Justification:** Throughput against gas limits not monitored.
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** doesn't apply
   2. **Status:** GREEN
   3. **Justification:** Throughput is bounded by product caps or the underlying chains.

## Resilience

**Acronyms:**

- RTO (recovery time objective): how long until the thing works again
- RPO (recovery point objective): how much data you can lose
- SPOF (single point of failure): anything without redundancy whose loss takes the component down

1. Degradation behavior: when this group (or its dependencies) fail, what does the user see?
   1. **Value:** graceful degradation
   2. **Status:** GREEN
   3. **Justification:** L1/L2 outages pause the protocol with funds safe, and a compromised rollup is covered by the freeze + refund escape hatch.
2. Last tested RTO / RPO _(date last restore/failover drill actually happened)_
   1. **Value:** RTO: never tested on prod, RPO: never tested on prod
   2. **Status:** RED
   3. **Justification:** L2 state needs to be conserved by the L2 node provider for enough time to allow a migration.
   4. **Objectives**
      - **Recovery time objective**: Days (freeze + migrate to a new portal version)
      - **Recovery point objective**: last proven checkpoint, all data available
3. SPOF count _(single instances, single-AZ resources, singleton cron jobs, single humans who alone understand it)_
   1. **Value:** 0
   2. **Status:** GREEN
   3. **Justification:** Anybody can run an archive node to store all L2 historical data.

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. Ethereum L1 - external - when it fails: no deposits, withdrawals, refunds or freezes can execute.
2. Aztec rollup - external - when it halts: no L2 transfers or withdrawals, when compromised: freeze + refund paths are the escape hatch
3. TEE - internal - when it fails: notes cannot be spent and withdrawals cannot be finalized
