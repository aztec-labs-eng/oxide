# Relayer - Scorecard

[← All scorecards](README.md#component-groupings)

## Overview

1. **Component group:** Relayer
2. **Owner:** Spyros
3. **Backup owner:** none
4. **Component group status:** RED
5. **Last reviewed:** 2026-07-24

## Component Description

Permissionless software that watches public Oxide state and submits profitable L1 transactions: executing L1 operations broadcast on L2 (the sweeps of funded SIPAs into the deposit pool among them), finalizing tipped withdrawals (fetching the TEE cosignature), and starting early partial-epoch proofs for prover rewards. Anyone can run one with their own funded L1 signer. Labs runs an instance on test environments only; on prod, external parties relay permissionlessly with the published image.

## Interfaces

Anything a user or developer can interact with, directly or indirectly.

1. **Direct:**
   - The relayer CLI / docker image (public operator one-liner, configured from the deployment env manifest)
   - The per-version Labs instance on its EC2 host (systemd service, local job stores, structured logs)

2. **Indirect:**
   - Withdrawals processed on L1 with the TEE finalization signatures
   - L1 operations executed via the `OperationExecutor`, SIPA sweeps included
   - Early partial-epoch proofs and prover-claim rewards

## Relevant User Journeys

- Deposit to name
- Withdraw to L1
- Move to a new portal version

## Tier

1. **Tier:** 1
2. **Justification:** The relayer has no privileged role and cannot touch user funds.

## CI/CD

1. Time from "change lands in `main`" to deployed
   1. **Value:** to dev: manual, 30 minutes; to prod: n/a (no Labs relayer on prod)
   2. **Status:** YELLOW
   3. **Justification:** No automatic CD set up for dev.
2. Rollback last tested
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:**
3. Change failure rate (% of deploys leading to rollback or incident)
   1. **Value:** occasional
   2. **Status:** RED
   3. **Justification:** The deploy scripts fail occasionally. The deployment to prod is manual.

## Security

1. Secrets securely and consistently handled?
   1. **Value:** partially
   2. **Status:** GREEN
   3. **Justification:** Prod operators custody their own keys.
2. Who can touch prod? Least-privilege behind SSO+MFA?
   1. **Value:** nobody at Labs
   2. **Status:** GREEN
   3. **Justification:** Prod relaying is permissionless external operators.
3. Date of last open HIGH/CRITICAL finding (LabsBox / audits)
   1. **Value:** 2026-07-24
   2. **Status:** RED
   3. **Justification:** [HIGH found today](https://linear.app/aztec-labs/issue/OX-923/oxide-first-party-relayer-marks-l1-operations-and-withdrawals-done-at)

## Observability

1. Does every critical user journey through this component/group have an SLO-backed alert?
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** no alerts; nothing watches whether external relayers
2. Alerts are actionable (minimal or filter-able spam)
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** no alerts
3. Time to root cause tooling: alert → offending request/trace/log in one tool? Trace coverage on the critical path is the proxy.
   1. **Value:** no
   2. **Status:** RED
   3. **Justification:** no alerts

## Scalability

**Definition:** Safety factor (or "headroom") is the confirmed/load-tested breaking point divided by expected peak.

1. Safety factor (headroom) measured
   1. **Value:** never
   2. **Status:** RED
   3. **Justification:** No load test of sweep or withdrawal batch throughput.
2. Presumed bottleneck is named and monitored
   1. **Value:** named, not monitored
   2. **Status:** RED
   3. **Justification:** No monitoring on relayer performance
3. Time to add capacity: auto-scale in minutes vs. a manual provisioning ticket
   1. **Value:** days
   2. **Status:** GREEN
   3. **Justification:** Permissionless: we can't improve this.

## Resilience

**Acronyms:**

- RTO (recovery time objective): how long until the thing works again
- RPO (recovery point objective): how much data you can lose
- SPOF (single point of failure): anything without redundancy whose loss takes the component down

1. Degradation behavior: when this group (or its dependencies) fail, what does the user see?
   1. **Value:** graceful degradation
   2. **Status:** YELLOW
   3. **Justification:** All relayed flows are permissionless, so other relayers or the user can pick up the work; but repeated unprofitable skips can [permanently tombstone withdrawal jobs](https://linear.app/aztec-labs/issue/OX-845/oxide-withdrawal-relayer-permanently-tombstones-valid-never-submitted).
2. Last tested RTO / RPO
   1. **Value:** RTO: never tested, RPO: never tested
   2. **Status:** RED
   3. **Justification:** Job state is a local DB re-derivable by rescanning the chains; a rebuild has never been formally tested.
   4. **Objectives**
      - **Recovery time objective**: Minutes (relaunch the relayer host)
      - **Recovery point objective**: All re-derivable from chain rescan
3. SPOF count
   1. **Value:** 0
   2. **Status:** GREEN
   3. **Justification:** permissionless, should work as long as somebody is relaying.

## Dependencies

Every component or component group this one depends on. Both external and internal dependencies.

1. Ethereum L1 RPC - external - when it fails: relayer cannot execute L1 operations or finalize withdrawals
2. Aztec L2 RPC - external - when it fails: relayer cannot watch L2 for withdrawal and L1 operation events
3. TEE / enclave - internal - when it fails: relayer cannot obtain the enclave co-signature needed to finalize a withdrawal
4. Resolver - internal - when it fails: no new SIPA broadcasts to act on
5. Deployment-env manifest - internal - when stale or wrong: the relayer configures itself against the wrong contracts at startup
6. Oxide Periphery (subsidy contracts) - internal - when subsidy run dry: work turns unprofitable and is deferred, or eventually tombstoned for withdrawals

[← All scorecards](README.md#component-groupings)
