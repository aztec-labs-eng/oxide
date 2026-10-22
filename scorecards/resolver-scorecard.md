# Resolver - Scorecard

[← All scorecards](README.md#component-groupings)

## Overview

1. **Component group:** Resolver
2. **Owner:** Spyros
3. **Backup owner:** none
4. **Component group status:** RED
5. **Last reviewed:** 2026-07-27

## Component Description

The off-chain half of deposit-to-name. A gateway service answers CCIP-read resolutions by deriving a fresh SIPA for the recipient and proving the derivation with the resolver circuit, a watcher observes deposits landing at resolved SIPAs and broadcasts them on L2 so recipients can discover their funds. Includes the account registry resolver record and its keys, and the shared store of in-flight resolutions. The resolver circuit itself and its verifier are not considered here, they belong to the periphery scorecard.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - CCIP-read gateway HTTP endpoint (behind API Gateway), rate limited fleet-wide and throttled at the edge
   - The resolver record in `AccountRegistry` managed with the record-owner key
   - Broadcast L2 transactions sent from the resolver's L2 account: the recipient's note on the L2 token plus the sweep as an L1 operation for relayers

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

[CI](../.github/workflows/ci-tf-checks.yml) runs Terraform format checks, validation, and [namespace tests](../infra/resolver/foundation/tests/namespace.tftest.hcl) with mock providers. The tests check long operator IDs and verify that existing resource names do not change.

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
   1. **Value:** the two that exist are
   2. **Status:** YELLOW
   3. **Justification:** Both alerts (rate-limiter outage, monthly budget at 100% actual / 80% forecast) are actionable and low-noise; the gap is coverage, which is #1's row.
3. Time to root cause tooling: alert → offending request/trace/log in one tool? Trace coverage on the critical path is the proxy.
   1. **Value:** partially
   2. **Status:** RED
   3. **Justification:** Gateway logs are in CloudWatch with a metric filter + alarm on rate-limiter unavailability (the one failure that would otherwise be invisible, since a routine cache blip and a stale AUTH token look identical from outside). No request tracing, and the watcher's logs still live on its host.

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** 2026-08-03, breaking point = the configured caps (2 resolve/s sustained, burst 50, 70 concurrent)
   2. **Status:** YELLOW
   3. **Justification:** Load-tested on dev through the deployed Lambda (`ops:resolver-load-test`): latency is flat across concurrency 1/5/8 because every resolve gets its own instance, so throughput is bounded by the edge throttle rather than proving contention, with ~9× headroom to the 30 s API ceiling. The breaking point is a chosen knob, not a discovered cliff — raising it is a config change, but the caps are deliberately low (see #3).
2. Presumed bottleneck is named and monitored
   1. **Value:** measured, logged, not alerted
   2. **Status:** RED
   3. **Justification:** Proof generation confirmed as the bottleneck (~96% of a ~4 s resolve at the deployed memory setting); the gateway logs per-request reads/proof/total timing, but no metric or alert on it.
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** yes — one config change, no provisioning
   2. **Status:** YELLOW
   3. **Justification:** The gateway is a stateless fleet on Lambda over a shared SQL store, so headroom is the reserved-concurrency cap × ~1 proof per resolve, and adding capacity is raising that cap (plus the matching edge throttle) rather than provisioning anything. Still YELLOW, not GREEN: the cap is deliberately low because the cost asymmetry against an attacker is brutal — one HTTP request buys seconds of the resolver's CPU — so under sustained attack the gateway sheds load by design. Spend is bounded either way (concurrency cap + edge throttle + budget alert), and the per-resolve figure the caps are derived from is measured on dev at the deployed memory setting: 4 s typical, 8 s worst case, the latter being what the caps are sized against.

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
   2. **Status:** YELLOW
   3. **Justification:** In-flight resolution secrets now live in managed Postgres with daily automated snapshots, so losing a host no longer loses them and a gateway instance holds nothing. Still untested, and the instance is single-AZ.
   4. **Objectives**
      - **Recovery time objective**: Minutes
      - **Recovery point objective**: No funded resolution may be lost
3. SPOF count
   1. **Value:** 4
   2. **Status:** RED
   3. **Justification:** The gateway fleet is no longer one of them, but four remain: the singleton watcher/broadcaster host, the single-AZ database, the single-node rate-limiter cache (unreachable ⇒ every resolve refused, by design), and the single NAT gateway.

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. Ethereum L1 RPC - external - when it fails: the gateway can't read the registry and the watcher can't see deposits; resolutions and broadcasts stall
2. Aztec L2 RPC - external - when it fails: SIPA broadcasts can't land; recipients can't discover funded deposits without recovery
3. Oxide Periphery (`AccountRegistry` + resolver record) - internal - when the record is wrong or repointed: resolutions fail on-chain proof verification or route deposits to the wrong pool
4. AWS (Lambda + API Gateway + RDS + ElastiCache + EC2) - external - when it fails: full service outage; only runs on AWS. Lambda + API Gateway serve the gateway fleet, RDS holds the shared resolution store, ElastiCache the fleet-wide rate-limit buckets (unreachable ⇒ resolves refused, by design), EC2 the singleton watcher.

[← All scorecards](README.md#component-groupings)
