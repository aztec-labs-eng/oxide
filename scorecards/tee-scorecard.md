# TEE - Scorecard

[← All scorecards](README.md#component-groupings)

## Overview

1. **Component group:** TEE
2. **Owner:** Alvaro
3. **Backup owner:** none
4. **Component group status:** RED
5. **Last reviewed:** 2026-08-05

## Component Description

The second layer of security that prevents exploits in the proving system from impacting portalled tokens. AWS nitro enclaves that receive witnesses of correctness of spent notes, and that emit signatures attesting the correctness of created notes.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - Enclave RPC
   - TEE proxy service
   - TEE router service
   - Registration tooling (L1/L2 entrypoints / state, tooling to register TEEs)
   - Clientside library (oxide-client)

2. **Indirect:**
   - Per-note signatures
   - DA components of TEE-blessed TXs
   - L1 cosignature verification on withdrawals

## Relevant User Journeys

- Transfer on L2
- Withdraw to L1
- Withdraw after freeze
- Move to a new portal version
- Bring an enclave online

## Tier

1. **Tier:** 0
2. **Justification:** A user publishing invalid TEE signatures (for example from a non registered enclave) renders created notes invalid.

## CI/CD

1. Time from "change lands in `main`" to deployed
   1. **Value:** to dev: manual, 30 minutes; to prod: n/a
   2. **Status:** RED
   3. **Justification:** No automatic CD set up.
2. Rollback last tested
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:** No rollback system set up
3. Change failure rate (% of deploys leading to rollback or incident)
   1. **Value:** occasional
   2. **Status:** YELLOW
   3. **Justification:** The deploy scripts fail occasionally.

## Security

1. Secrets securely and consistently handled?
   1. **Value:** partially
   2. **Status:** YELLOW
   3. **Justification:** Signing keys never leave the enclave, and we implemented security team changes to hardening. No key approves enclaves: the TeeRegistry of a bridge factory accepts one PCR0, which reviewers in a GitHub environment approve when the factory is deployed. The PortalFactory owner key, which deploys portals, is stored on AWS secrets manager, with no rotation.
2. Who can touch prod? Least-privilege behind SSO+MFA?
   1. **Value:** unknown
   2. **Status:** RED
   3. **Justification:** Unknown in prod
3. Date of last open HIGH/CRITICAL finding (LabsBox / audits)
   1. **Value:** 2026-07-27
   2. **Status:** YELLOW
   3. **Justification:** [Less than 30 days without a HIGH](https://linear.app/aztec-labs/issue/OX-927/oxide-malformed-witness-byte-arrays-in-a-signing-request-crash-the)

## Observability

1. Does every critical user journey through this component/group have an SLO-backed alert?
   1. **Value:** some
   2. **Status:** YELLOW
   3. **Justification:** Basic alerts
2. Alerts are actionable (minimal or filter-able spam)
   1. **Value:** yes
   2. **Status:** YELLOW
   3. **Justification:** Basic alerts
3. Time to root cause tooling: alert → offending request/trace/log in one tool? Trace coverage on the critical path is the proxy.
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** no trace coverage

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** 2026-07-28
   2. **Status:** YELLOW
   3. **Justification:** We can manually scale tees, and we make the most of the tee instances. No prevention against DOS attacks.
2. Presumed bottleneck is named and monitored
   1. **Value:** tee-enclave/README.md
   2. **Status:** YELLOW
   3. **Justification:** Performance bottlenecks identified and tracked, load tests run manually.
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** minutes
   2. **Status:** YELLOW
   3. **Justification:** Requires manual intervention on the aws console to increase desired capacity

## Resilience

**Acronyms:**

- RTO (recovery time objective): how long until the thing works again
- RPO (recovery point objective): how much data you can lose
- SPOF (single point of failure): anything without redundancy whose loss takes the component down

1. Degradation behavior: when this group (or its dependencies) fail, what does the user see?
   1. **Value:** graceful degradation
   2. **Status:** GREEN
   3. **Justification:** In theory, the app and relayer should only interact with the tee when actually spending notes/deposits.
2. Last tested RTO / RPO
   1. **Value:** RTO: <10 minutes, RPO: doesn't apply
   2. **Status:** GREEN
   3. **Justification:** The scaling group replaces tees if broken, but it takes minutes to register them on l1 and mirror the registration on l2. Best we can do for now. RPO doesn't apply, the TEE holds no data.
   4. **Objectives**
      - **Recovery time objective**: Minutes
      - **Recovery point objective**: Doesn't apply.
3. SPOF count
   1. **Value:** 0
   2. **Status:** GREEN
   3. **Justification:** TEEs can scale, router can scale, elb is managed.

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. Ethereum L1 RPC - external - when it fails: no TEEs can be registered
2. Aztec L2 RPC - external - when it fails: users can't create witnesses for the TEE
3. AWS - external - when it fails: The TEE suffers an outage: can only run on AWS.

[← All scorecards](README.md#component-groupings)
