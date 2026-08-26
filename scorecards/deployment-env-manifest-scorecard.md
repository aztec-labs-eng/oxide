# Deployment-env manifest - Scorecard

[← All scorecards](README.md#component-groupings)

## Overview

1. **Component group:** Deployment-env manifest
2. **Owner:** Spyros
3. **Backup owner:** none
4. **Component group status:** RED
5. **Last reviewed:** 2026-07-24

## Component Description

A JSON document per environment (`<deployment-env>.json`) served through CloudFront that tells clients what is deployed where: the shared contract handles plus, per version, the portal / token / deposit router / enclave tuple with provenance (git sha, refund VK hashes). Published as a schema-validated step of the deploy pipeline; read by the app and the relayer to configure themselves.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - `<deployment-env>.json` behind CloudFront, read by the app and relayer to pick portal, deposit router, enclave, and service addresses
   - The registry publish step of the deploy pipeline (schema-validated read-modify-write + CloudFront invalidation)

## Relevant User Journeys

- Deposit to name
- Transfer on L2
- Withdraw to L1
- Withdraw after freeze
- Move to a new portal version

## Tier

1. **Tier:** 0
2. **Justification:** The app and the relayer trust the registry for portal and enclave addresses, so a poisoned entry redirects deposits to attacker contracts.

## CI/CD

1. Time from "change lands in `main`" to deployed
   1. **Value:** to dev: manual, minutes; to prod: n/a
   2. **Status:** RED
   3. **Justification:** No automatic CD set up; the registry only changes as a step of manual deploys.
2. Rollback last tested
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:** The bucket is versioned so rollback is one object-version restore; never drilled.
3. Change failure rate (% of deploys leading to rollback or incident)
   1. **Value:** occasional
   2. **Status:** YELLOW
   3. **Justification:** The deploy scripts fail occasionally; the publisher validates against the schema before upload, so failures fail closed.

## Security

1. Secrets securely and consistently handled?
   1. **Value:** yes
   2. **Status:** GREEN
   3. **Justification:** No secrets
2. Who can touch prod? Least-privilege behind SSO+MFA?
   1. **Value:** unknown
   2. **Status:** RED
   3. **Justification:** Unknown in prod
3. Date of last open HIGH/CRITICAL finding (LabsBox / audits)
   1. **Value:** never
   2. **Status:** GREEN
   3. **Justification:** No finding ever filed against the registry.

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
   3. **Justification:** Nothing watches the published object; corruption or staleness would be found by users first.

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** doesn't apply
   2. **Status:** GREEN
   3. **Justification:** A single small static object on CloudFront.
2. Presumed bottleneck is named and monitored
   1. **Value:** doesn't apply
   2. **Status:** GREEN
   3. **Justification:** CloudFront serves it; no realistic bottleneck.
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** doesn't apply
   2. **Status:** GREEN
   3. **Justification:** The CDN scales itself.

## Resilience

**Acronyms:**

- RTO (recovery time objective): how long until the thing works again
- RPO (recovery point objective): how much data you can lose
- SPOF (single point of failure): anything without redundancy whose loss takes the component down

1. Degradation behavior: when this group (or its dependencies) fail, what does the user see?
   1. **Value:** full outage of app
   2. **Status:** RED
   3. **Justification:** Nowhere to read relevant addresses.
2. Last tested RTO / RPO
   1. **Value:** RTO: never tested, RPO: never tested
   2. **Status:** RED
   3. **Justification:** The document is regenerable from SSM state by re-running the registry step and the bucket is versioned, but backup restore never tested.
   4. **Objectives**
      - **Recovery time objective**: Minutes (restore the object version or re-publish)
      - **Recovery point objective**: All recoverable
3. SPOF count
   1. **Value:** 1
   2. **Status:** GREEN
   3. **Justification:** a single S3 object in one region; S3 durability, bucket versioning and regenerability make loss unlikely

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. AWS (S3 + CloudFront + KMS) - external - when it fails: new client sessions can't start; cached copies keep working
2. Deploy pipeline + SSM state - internal - when it fails: the registry goes stale or cannot be regenerated from source data

[← All scorecards](README.md#component-groupings)
