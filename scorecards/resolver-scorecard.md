# Resolver - Scorecard

[← All scorecards](README.md#component-groupings)

## Overview

1. **Component group:** Resolver
2. **Owner:** Spyros
3. **Backup owner:** none
4. **Component group status:** RED
5. **Last reviewed:** 2026-07-27

## Component Description

The off-chain half of deposit-to-name. A gateway service answers CCIP-read resolutions by deriving a fresh SIPA for the recipient and proving the derivation with the resolver circuit, a watcher observes deposits landing at resolved SIPAs and broadcasts them on L2 so recipients can discover their funds. Includes the account registry resolver record and its keys, and the service's local store of in-flight resolutions. The resolver circuit itself and its verifier are not considered here, they belong to the periphery scorecard.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - CCIP-read gateway HTTP endpoint (behind CloudFront), rate limited
   - The resolver record in `AccountRegistry` managed with the record-owner key
   - `broadcast_sipa` L2 transactions sent from the resolver's L2 account

2. **Indirect:**
   - Resolution proofs verified on L1 by `resolveWithProof` against the pinned verifier
   - SIPA broadcasts recipients sync to discover deposits
   - Per-day nonce and shared-secret derivation baked into every resolved deposit

## Relevant User Journeys

- Deposit to name
- Move to a new portal version

## Tier

1. **Tier:** 1
2. **Justification:** An outage blocks deposit-to-name, and losing the store strands funded deposits until recipients use the recovery kit, so no loss of funds.

## CI/CD

1. Time from "change lands in `main`" to deployed
   1. **Value:** to dev: manual, 30 minutes; to prod: n/a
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
   3. **Justification:** Keys on AWS Secrets manager with no rotation
2. Who can touch prod? Least-privilege behind SSO+MFA?
   1. **Value:** unknown
   2. **Status:** RED
   3. **Justification:** Unknown in prod
3. Date of last open HIGH/CRITICAL finding (LabsBox / audits)
   1. **Value:** 2026-07-14
   2. **Status:** YELLOW
   3. **Justification:** [Less than 30 days without a HIGH](https://linear.app/aztec-labs/issue/OX-839/oxide-resolver-watcher-permanently-skips-a-funded-deposit-mined-before)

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
   3. **Justification:** Logs live on the single service host; no request tracing.

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** 2026-07-27, breaking point ~2 concurrent resolves (~0.085/s)
   2. **Status:** RED
   3. **Justification:** Load-tested on dev (`ops:resolver-load-test`): one resolve is ~11.7 s of native-bb proving that saturates the whole host — bb parallelizes a single proof, so proofs run one at a time and a third concurrent request exceeds CloudFront's 30 s origin timeout and 504s. The dev host is a t3a.2xlarge (AMD EPYC 7571, Zen 1, 4 physical cores, half-width AVX2); the same proof takes ~5 s on modern 8-core silicon, so a large part of this figure is the instance generation, not the circuit.
2. Presumed bottleneck is named and monitored
   1. **Value:** measured, logged, not alerted
   2. **Status:** RED
   3. **Justification:** Proof generation confirmed as the bottleneck (~11.7 s of a ~11.9 s request); the gateway logs per-request reads/proof/total timing, but no metric or alert on it.
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** Cannot scale horizontally until the store is shared (not a problem to do) but each added instance buys only ~0.085 resolves/s. We could use AWS lambda here to scale elasticly which I think would make it workable under normal load but even with lambda any DoS attack would just kill it as the assymetry of cost here is brutal. Untried cheap win first: the host is a 2017-generation burstable instance, and moving to current-generation compute should cut per-proof time several-fold before any re-architecture.

## Resilience

**Acronyms:**

- RTO (recovery time objective): how long until the thing works again
- RPO (recovery point objective): how much data you can lose
- SPOF (single point of failure): anything without redundancy whose loss takes the component down

1. Degradation behavior: when this group (or its dependencies) fail, what does the user see?
   1. **Value:** full outage of deposit-to-name
   2. **Status:** YELLOW
   3. **Justification:** New resolutions fail closed (sender's wallet errors); already-funded SIPAs wait persisted in the store until the watcher/broadcaster returns.
2. Last tested RTO / RPO
   1. **Value:** RTO: never tested, RPO: never tested
   2. **Status:** RED
   3. **Justification:** The store holds in-flight resolution secrets with no backup; losing the host disk strands funded-but-unbroadcast deposits into the recovery flow.
   4. **Objectives**
      - **Recovery time objective**: Minutes
      - **Recovery point objective**: No funded resolution may be lost
3. SPOF count
   1. **Value:** 2
   2. **Status:** RED
   3. **Justification:** single service instance on a single AZ; its local store is the only stored copy of in-flight resolution secrets

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. Ethereum L1 RPC - external - when it fails: the gateway can't read the registry and the watcher can't see deposits; resolutions and broadcasts stall
2. Aztec L2 RPC - external - when it fails: SIPA broadcasts can't land; recipients can't discover funded deposits without recovery
3. Oxide Periphery (`AccountRegistry` + resolver record) - internal - when the record is wrong or repointed: resolutions fail on-chain proof verification or route deposits to the wrong pool
4. AWS (EC2 + CloudFront) - external - when it fails: full service outage; only runs on AWS

[← All scorecards](README.md#component-groupings)
